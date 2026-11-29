import { randomUUID } from "node:crypto";
import { QdrantClient, type Schemas } from "@qdrant/js-client-rest";
import { Pool, type QueryResult, type QueryResultRow } from "pg";

import {
	DEFAULT_EMBEDDING_MODEL,
	modelProviderOverrideFromEnv,
} from "../core/ai/model-environment";
import {
	createAiProviderRegistry,
	ingestFigureCaptionConfigFromEnv,
} from "../core/ai/provider-registry";
import type { ParsedFigureAsset } from "../core/contracts";
import { QdrantIngestWriteStore, VlmFigureCaptioner } from "../core/ingest";
import type { DocumentObjectStorage } from "../core/object-storage/contracts";
import { documentObjectStorage } from "../core/object-storage/factory";
import { LocalObjectStorage } from "../core/object-storage/local";
import {
	LiteParseProvider,
	MinerU302Provider,
	MinerUProvider,
	type ParseSourceLoader,
	PdfDocumentParser,
} from "../core/parsing";
import { createEmbeddingProvider } from "../core/retrieval/embedding/provider";
import {
	parseQdrantDistance,
	QdrantCollectionManager,
	type QdrantVectorSchema,
} from "../core/retrieval/qdrant/collection-manager";
import { observePostgresPoolErrors } from "../db/pool-observability";
import { logger } from "../lib/observability";
import type { WorkerRuntimeConfig } from "./config";
import type { GenerationCleanupJob } from "./contracts";
import { DocumentAclProjectionOperations } from "./document-acl-projection";
import {
	DocumentDeleteExternalOperations,
	PostgresDocumentDeleteTransactions,
} from "./document-delete-ports";
import {
	LocalDocumentIngestSource,
	ObjectStorageDocumentIngestSource,
	PostgresDocumentIngestScope,
} from "./document-ingest-production";
import {
	assertDocumentContentHash,
	DocumentIngestStager,
	type FigureAssetStorePort,
} from "./document-ingest-staging";
import { PostgresDocumentIngestTransactions } from "./document-ingest-transactions";
import { WorkerTaskError } from "./errors";
import type {
	GenerationCleanupDeleteResult,
	GenerationCleanupStepPort,
	JobTransactionPort,
	WorkerPorts,
} from "./ports";

type QdrantFilter = Schemas["Filter"];

interface SqlClient {
	query<R extends QueryResultRow = QueryResultRow>(
		text: string,
		values?: unknown[],
	): Promise<QueryResult<R>>;
	release(): void;
}

export interface SqlPool {
	connect(): Promise<SqlClient>;
}

export interface QdrantDeleteClient {
	delete(
		collection: string,
		input: {
			filter: QdrantFilter;
			wait: boolean;
			ordering: "strong";
		},
	): Promise<{
		operation_id?: number | null;
		status: Schemas["UpdateStatus"];
	}>;
}

export function configuredMinerUProvider(
	env: Readonly<Record<string, string | undefined>> = process.env,
): "self_hosted" | "302ai" {
	const provider = env.MINERU_PROVIDER?.trim().toLowerCase() || "self_hosted";
	if (provider !== "self_hosted" && provider !== "302ai") {
		throw new Error(
			`Unsupported MINERU_PROVIDER=${provider}; expected self_hosted or 302ai`,
		);
	}
	return provider;
}

interface CleanupRow extends QueryResultRow {
	generation_id: string;
	organization_id: string;
	workspace_id: string;
	library_id: string;
	document_id: string;
	cleanup_job_id: string | null;
	execution_engine: "python" | "dbos";
	sweep_status: "pending" | "sweeping" | "deleted" | "error";
}

interface JobRow extends QueryResultRow {
	status:
		| "queued"
		| "running"
		| "retry"
		| "cancelling"
		| "cancelled"
		| "completed"
		| "failed"
		| "dead";
	attempt: number;
	max_attempts: number;
}

const MAX_ERROR_LENGTH = 8_000;

function requiredEnvironment(name: string, fallback?: string): string {
	const value = process.env[name]?.trim() || fallback?.trim();
	if (!value) {
		throw new Error(`${name} is required for production worker ports`);
	}
	return value;
}

function positiveInteger(name: string, fallback: number): number {
	const value = Number(process.env[name] ?? fallback);
	if (!Number.isInteger(value) || value <= 0) {
		throw new Error(`${name} must be a positive integer`);
	}
	return value;
}

function enabledByDefault(name: string): boolean {
	return !["0", "false"].includes(
		process.env[name]?.trim().toLowerCase() ?? "",
	);
}

function scopedCleanupFilter(input: GenerationCleanupJob): QdrantFilter {
	return {
		must: [
			{
				key: "tenant_id",
				match: { value: input.organizationId },
			},
			{
				key: "workspace_id",
				match: { value: input.workspaceId },
			},
			{
				key: "generation_id",
				match: { value: input.payload.generation_id },
			},
		],
	};
}

function assertCleanupScope(
	row: CleanupRow,
	input: GenerationCleanupJob,
): void {
	const matches =
		row.generation_id === input.payload.generation_id &&
		row.organization_id === input.organizationId &&
		row.workspace_id === input.workspaceId &&
		row.library_id === input.payload.library_id &&
		row.document_id === input.payload.document_id &&
		row.execution_engine === "dbos" &&
		row.cleanup_job_id === input.jobId;
	if (!matches) {
		throw new WorkerTaskError(
			"Generation cleanup job does not match its persisted scope",
			"generation_cleanup_scope_mismatch",
			"permanent",
		);
	}
}

export class PostgresGenerationCleanupTransactions
	implements JobTransactionPort
{
	constructor(private readonly pool: SqlPool) {}

	async markGenerationSweeping(
		input: GenerationCleanupJob,
	): Promise<"sweep" | "already_deleted"> {
		return this.transaction(async (client) => {
			await this.lockDocument(client, input);
			const cleanup = await this.lockCleanup(client, input);
			const job = await this.lockJob(client, input);

			if (cleanup.sweep_status === "deleted") {
				return "already_deleted";
			}
			if (job.status === "completed") {
				throw new WorkerTaskError(
					"Completed cleanup job has a non-deleted cleanup row",
					"generation_cleanup_projection_mismatch",
					"permanent",
				);
			}
			await this.assertGenerationInactive(client, input);

			if (
				cleanup.sweep_status === "pending" ||
				cleanup.sweep_status === "error"
			) {
				const updated = await client.query(
					`
						UPDATE app.generation_cleanup_queue
						SET sweep_status = 'sweeping',
							sweep_attempts = sweep_attempts + 1,
							sweep_last_error = NULL,
							sweep_updated_at = now(),
							updated_at = now()
						WHERE generation_id = $1
						  AND organization_id = $2
						  AND workspace_id = $3
						  AND sweep_status IN ('pending', 'error')
					`,
					[
						input.payload.generation_id,
						input.organizationId,
						input.workspaceId,
					],
				);
				if (updated.rowCount !== 1) {
					throw new WorkerTaskError(
						"Generation cleanup sweeping CAS failed",
						"generation_cleanup_cas_failed",
						"transient",
					);
				}
			}

			const updatedJob = await client.query(
				`
						UPDATE app.jobs
						SET status = 'running',
							stage = 'cleanup',
							attempt = CASE
								WHEN status IN ('queued', 'retry') THEN attempt + 1
								ELSE attempt
							END,
							started_at = coalesce(started_at, now()),
							finished_at = NULL,
							error_code = NULL,
							error = NULL,
							updated_at = now()
					WHERE id = $1
					  AND organization_id = $2
					  AND workspace_id = $3
					  AND type = 'generation.cleanup'
					  AND execution_engine = 'dbos'
					  AND status IN ('queued', 'retry', 'running')
					`,
				[input.jobId, input.organizationId, input.workspaceId],
			);
			if (updatedJob.rowCount !== 1) {
				throw new WorkerTaskError(
					"Generation cleanup job running CAS failed",
					"generation_cleanup_job_cas_failed",
					"permanent",
				);
			}
			return "sweep";
		});
	}

	async markGenerationDeleted(
		input: GenerationCleanupJob,
		result: GenerationCleanupDeleteResult,
	): Promise<void> {
		await this.transaction(async (client) => {
			await this.lockDocument(client, input);
			const cleanup = await this.lockCleanup(client, input);
			const job = await this.lockJob(client, input);

			if (cleanup.sweep_status !== "deleted") {
				await this.assertGenerationInactive(client, input);
				if (cleanup.sweep_status !== "sweeping") {
					throw new WorkerTaskError(
						"Generation cleanup can only finish from sweeping",
						"generation_cleanup_invalid_state",
						"permanent",
					);
				}
				const updated = await client.query(
					`
						UPDATE app.generation_cleanup_queue
						SET sweep_status = 'deleted',
							sweep_last_error = NULL,
							sweep_updated_at = now(),
							updated_at = now()
						WHERE generation_id = $1
						  AND organization_id = $2
						  AND workspace_id = $3
						  AND sweep_status = 'sweeping'
					`,
					[
						input.payload.generation_id,
						input.organizationId,
						input.workspaceId,
					],
				);
				if (updated.rowCount !== 1) {
					throw new WorkerTaskError(
						"Generation cleanup completion CAS failed",
						"generation_cleanup_cas_failed",
						"transient",
					);
				}
			}

			const updatedJob = await client.query(
				`
					UPDATE app.jobs
					SET status = 'completed',
						stage = 'done',
						progress = 100,
						result = $4::jsonb,
						error_code = NULL,
						error = NULL,
						finished_at = coalesce(finished_at, now()),
						updated_at = now()
					WHERE id = $1
					  AND organization_id = $2
					  AND workspace_id = $3
					  AND type = 'generation.cleanup'
					  AND execution_engine = 'dbos'
					  AND status <> 'completed'
				`,
				[
					input.jobId,
					input.organizationId,
					input.workspaceId,
					JSON.stringify(result),
				],
			);
			if (updatedJob.rowCount !== 1 && job.status !== "completed") {
				throw new WorkerTaskError(
					"Generation cleanup job completion CAS failed",
					"generation_cleanup_job_cas_failed",
					"transient",
				);
			}
		});
	}

	async markGenerationError(
		input: GenerationCleanupJob,
		error: {
			code: string;
			message: string;
			retryable: boolean;
		},
	): Promise<void> {
		await this.transaction(async (client) => {
			await this.lockDocument(client, input);
			const cleanup = await this.lockCleanup(client, input);
			const job = await this.lockJob(client, input);
			if (cleanup.sweep_status === "deleted" || job.status === "completed") {
				return;
			}

			const safeError = (
				error.message.trim() || "generation cleanup failed"
			).slice(0, MAX_ERROR_LENGTH);
			const updatedCleanup = await client.query(
				`
						UPDATE app.generation_cleanup_queue
						SET sweep_status = 'error',
							sweep_last_error = $4,
							sweep_updated_at = now(),
							updated_at = now()
						WHERE generation_id = $1
						  AND organization_id = $2
						  AND workspace_id = $3
						  AND execution_engine = 'dbos'
						  AND cleanup_job_id = $5
						  AND sweep_status IN ('pending', 'error', 'sweeping')
					`,
				[
					input.payload.generation_id,
					input.organizationId,
					input.workspaceId,
					safeError,
					input.jobId,
				],
			);
			if (updatedCleanup.rowCount !== 1) {
				throw new WorkerTaskError(
					"Generation cleanup error CAS failed",
					"generation_cleanup_cas_failed",
					"transient",
				);
			}

			const updatedJob = await client.query(
				`
						UPDATE app.jobs
						SET status = 'failed',
							stage = 'cleanup',
							next_attempt_at = NULL,
							error_code = $4,
							error = $5,
							finished_at = now(),
							updated_at = now()
					WHERE id = $1
					  AND organization_id = $2
					  AND workspace_id = $3
					  AND type = 'generation.cleanup'
					  AND execution_engine = 'dbos'
					  AND status <> 'completed'
				`,
				[
					input.jobId,
					input.organizationId,
					input.workspaceId,
					error.code,
					safeError,
				],
			);
			if (updatedJob.rowCount !== 1) {
				throw new WorkerTaskError(
					"Generation cleanup job error CAS failed",
					"generation_cleanup_job_cas_failed",
					"transient",
				);
			}
		});
	}

	private async transaction<T>(
		operation: (client: SqlClient) => Promise<T>,
	): Promise<T> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const result = await operation(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			try {
				await client.query("ROLLBACK");
			} catch {
				// Keep the failure that caused the rollback.
			}
			throw error;
		} finally {
			client.release();
		}
	}

	private async lockDocument(
		client: SqlClient,
		input: GenerationCleanupJob,
	): Promise<void> {
		await client.query(
			"SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
			[input.payload.document_id],
		);
		const document = await client.query(
			`
				SELECT id
				FROM app.documents
				WHERE id = $1
				  AND organization_id = $2
				  AND workspace_id = $3
				FOR UPDATE
			`,
			[input.payload.document_id, input.organizationId, input.workspaceId],
		);
		if (document.rowCount !== 1) {
			throw new WorkerTaskError(
				"Generation cleanup document scope no longer exists",
				"generation_cleanup_scope_missing",
				"permanent",
			);
		}
	}

	private async lockCleanup(
		client: SqlClient,
		input: GenerationCleanupJob,
	): Promise<CleanupRow> {
		const result = await client.query<CleanupRow>(
			`
				SELECT
					generation_id::text,
					organization_id::text,
					workspace_id::text,
					library_id::text,
					document_id::text,
					cleanup_job_id::text,
					execution_engine,
					sweep_status
				FROM app.generation_cleanup_queue
				WHERE generation_id = $1
				FOR UPDATE
			`,
			[input.payload.generation_id],
		);
		const row = result.rows[0];
		if (!row) {
			throw new WorkerTaskError(
				"Generation cleanup row no longer exists",
				"generation_cleanup_missing",
				"permanent",
			);
		}
		assertCleanupScope(row, input);
		return row;
	}

	private async lockJob(
		client: SqlClient,
		input: GenerationCleanupJob,
	): Promise<JobRow> {
		const result = await client.query<JobRow>(
			`
				SELECT status, attempt, max_attempts
				FROM app.jobs
				WHERE id = $1
				  AND organization_id = $2
				  AND workspace_id = $3
				  AND type = 'generation.cleanup'
				  AND execution_engine = 'dbos'
				FOR UPDATE
			`,
			[input.jobId, input.organizationId, input.workspaceId],
		);
		const row = result.rows[0];
		if (!row) {
			throw new WorkerTaskError(
				"Generation cleanup job scope no longer exists",
				"generation_cleanup_job_missing",
				"permanent",
			);
		}
		return row;
	}

	private async assertGenerationInactive(
		client: SqlClient,
		input: GenerationCleanupJob,
	): Promise<void> {
		const active = await client.query(
			`
				SELECT generation_id
				FROM app.active_document_generations
				WHERE generation_id = $1
			`,
			[input.payload.generation_id],
		);
		if (active.rowCount) {
			throw new WorkerTaskError(
				"Authoritative active generation cannot be deleted",
				"active_generation_cleanup_forbidden",
				"permanent",
			);
		}
	}
}

function sanitizeFigureFilenameSegment(value: string): string {
	const cleaned = value
		.replace(/[^a-zA-Z0-9._-]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return (cleaned || "figure").slice(0, 80);
}

const MAX_FIGURE_ASSET_BYTES = 10 * 1024 * 1024;

export class PostgresFigureAssetStore implements FigureAssetStorePort {
	constructor(
		private readonly pool: Pick<Pool, "query">,
		private readonly objectStorage: DocumentObjectStorage,
	) {}

	async persist(input: {
		organizationId: string;
		workspaceId: string;
		libraryUuid: string;
		documentId: string;
		documentVersionId: string;
		generationId: string;
		assets: readonly ParsedFigureAsset[];
	}): Promise<ReadonlySet<string>> {
		const persisted = new Set<string>();
		for (const [index, asset] of input.assets.entries()) {
			const identity = [
				input.organizationId,
				input.workspaceId,
				input.libraryUuid,
				input.documentId,
				input.documentVersionId,
				input.generationId,
				asset.figureId,
			];
			// An individual attempt must own the object it may have to delete.
			const storageKey = `org/${input.organizationId}/workspace/${input.workspaceId}/library/${input.libraryUuid}/document/${input.documentId}/version/${input.documentVersionId}/generation/${input.generationId}/figures/${index}-${randomUUID()}-${sanitizeFigureFilenameSegment(asset.figureId)}.${asset.extension}`;
			const stored = await this.objectStorage.putBytes(
				storageKey,
				asset.bytes,
				{
					contentType: asset.mimeType,
					maxBytes: MAX_FIGURE_ASSET_BYTES,
				},
			);
			let inserted: boolean;
			try {
				const result = await this.pool.query(
					`
				INSERT INTO app.document_figure_assets (
					organization_id,
					workspace_id,
					library_id,
					document_id,
					document_version_id,
					generation_id,
					figure_id,
					storage_key,
					mime_type,
					size_bytes,
					page_start,
					page_end
				) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
				ON CONFLICT (generation_id, figure_id) DO NOTHING
				`,
					[
						...identity,
						stored.key,
						asset.mimeType,
						stored.sizeBytes,
						asset.pageStart,
						asset.pageEnd,
					],
				);
				inserted = result.rowCount === 1;
				if (!inserted) {
					await this.verifyExistingAsset(identity, asset, stored.sizeBytes);
				}
			} catch (error) {
				try {
					await this.objectStorage.delete(stored.key);
				} catch (cleanupError) {
					throw new AggregateError(
						[error, cleanupError],
						"Failed to persist a figure asset and remove its uploaded object",
					);
				}
				throw error;
			}
			if (!inserted) {
				await this.objectStorage.delete(stored.key);
			}
			persisted.add(asset.figureId);
		}
		return persisted;
	}

	private async verifyExistingAsset(
		identity: string[],
		asset: ParsedFigureAsset,
		sizeBytes: number,
	): Promise<void> {
		const { rows } = await this.pool.query<{ storage_key: string }>(
			`
			SELECT storage_key
			FROM app.document_figure_assets
			WHERE organization_id = $1 AND workspace_id = $2 AND library_id = $3
			  AND document_id = $4 AND document_version_id = $5 AND generation_id = $6
			  AND figure_id = $7 AND mime_type = $8 AND size_bytes = $9
			  AND page_start IS NOT DISTINCT FROM $10 AND page_end IS NOT DISTINCT FROM $11
			`,
			[...identity, asset.mimeType, sizeBytes, asset.pageStart, asset.pageEnd],
		);
		const existing = rows[0];
		if (existing) {
			const bytes = await this.objectStorage.load(
				existing.storage_key,
				MAX_FIGURE_ASSET_BYTES,
			);
			if (Buffer.compare(bytes, asset.bytes) === 0) return;
		}
		throw new WorkerTaskError(
			"Figure asset conflicts with a previously stored asset for this generation",
			"document_figure_asset_conflict",
			"permanent",
		);
	}
}

export class QdrantGenerationCleanupStep implements GenerationCleanupStepPort {
	constructor(
		private readonly client: QdrantDeleteClient,
		private readonly collection: string,
		private readonly derivedStorage?: {
			pool: Pick<Pool, "query">;
			objectStorage: DocumentObjectStorage;
		},
	) {
		if (!collection.trim()) {
			throw new Error("Qdrant collection is required");
		}
	}

	async deleteGeneration(
		input: GenerationCleanupJob,
	): Promise<GenerationCleanupDeleteResult> {
		let deletedStorageObjects = 0;
		if (this.derivedStorage) {
			try {
				const assets = await this.derivedStorage.pool.query<{
					storage_key: string;
				}>(
					`
					SELECT storage_key
					FROM app.document_figure_assets
					WHERE generation_id = $1
					`,
					[input.payload.generation_id],
				);
				for (const row of assets.rows) {
					if (!row.storage_key) continue;
					if (await this.derivedStorage.objectStorage.delete(row.storage_key)) {
						deletedStorageObjects += 1;
					}
				}
				await this.derivedStorage.pool.query(
					`DELETE FROM app.document_figure_assets WHERE generation_id = $1`,
					[input.payload.generation_id],
				);
			} catch (error) {
				throw new WorkerTaskError(
					error instanceof Error
						? error.message
						: "Derived figure generation cleanup failed",
					"figure_generation_cleanup_failed",
					"transient",
				);
			}
		}
		try {
			const result = await this.client.delete(this.collection, {
				filter: scopedCleanupFilter(input),
				wait: true,
				ordering: "strong",
			});
			if (result.status !== "completed") {
				throw new Error(`Qdrant delete returned ${result.status}`);
			}
			return {
				deletedStorageObjects,
				qdrantOperationId: result.operation_id ?? null,
			};
		} catch (error) {
			throw new WorkerTaskError(
				error instanceof Error
					? error.message
					: "Qdrant generation delete failed",
				"qdrant_generation_delete_failed",
				"transient",
			);
		}
	}
}

export async function createWorkerPorts(
	config: WorkerRuntimeConfig,
): Promise<WorkerPorts> {
	const databaseUrl = requiredEnvironment("DATABASE_URL");
	const qdrantUrl = requiredEnvironment("QDRANT_URL", "http://localhost:6333");
	const qdrantCollection = requiredEnvironment(
		"QDRANT_COLLECTION",
		"unorag_chunks",
	);
	const storageDriver = process.env.DOCUMENT_STORAGE_DRIVER?.trim() || "local";
	if (storageDriver !== "local" && storageDriver !== "cos") {
		throw new Error(`unsupported DOCUMENT_STORAGE_DRIVER: ${storageDriver}`);
	}
	const documentStorageRoot =
		storageDriver === "local"
			? requiredEnvironment("DOCUMENT_STORAGE_ROOT")
			: undefined;
	const remoteStorage =
		storageDriver === "cos" ? documentObjectStorage() : undefined;
	const derivedObjectStorage: DocumentObjectStorage =
		remoteStorage ??
		new LocalObjectStorage(
			documentStorageRoot ?? requiredEnvironment("DOCUMENT_STORAGE_ROOT"),
		);
	const embeddingDimensions = positiveInteger("EMBEDDING_DIM", 1_024);
	if (!config.listenQueues.some((queue) => queue.startsWith("ingest-"))) {
		throw new Error("DBOS document ingest requires at least one ingest queue");
	}
	const { apiKey, baseUrl } = modelProviderOverrideFromEnv("EMBEDDING");
	const documentIngestConfig = {
		apiKey,
		baseUrl,
		model: requiredEnvironment("EMBEDDING_MODEL", DEFAULT_EMBEDDING_MODEL),
		dimensions: embeddingDimensions,
		protocol: process.env.EMBEDDING_PROTOCOL,
		sendDimensions: process.env.EMBEDDING_SEND_DIMENSIONS,
		batchSize: positiveInteger("EMBEDDING_BATCH_SIZE", 10),
		timeoutMs: positiveInteger("EMBEDDING_TIMEOUT_MS", 15_000),
		maxUploadBytes: positiveInteger(
			"DOCUMENT_MAX_UPLOAD_BYTES",
			50 * 1024 * 1024,
		),
	};
	const embeddings = createEmbeddingProvider({
		apiKey: documentIngestConfig.apiKey,
		baseUrl: documentIngestConfig.baseUrl,
		model: documentIngestConfig.model,
		dimensions: documentIngestConfig.dimensions,
		protocol: documentIngestConfig.protocol,
		sendDimensions: documentIngestConfig.sendDimensions,
		batchSize: documentIngestConfig.batchSize,
		timeoutMs: documentIngestConfig.timeoutMs,
	});
	const pool = observePostgresPoolErrors(
		new Pool({
			connectionString: databaseUrl,
			max: positiveInteger("DATABASE_POOL_MAX", 10),
			idleTimeoutMillis: 30_000,
			connectionTimeoutMillis: 5_000,
		}),
		"dbos-worker",
	);
	const qdrant = new QdrantClient({
		url: qdrantUrl,
		apiKey: process.env.QDRANT_API_KEY?.trim() || undefined,
		timeout: positiveInteger(
			"QDRANT_WRITE_TIMEOUT_MS",
			Math.max(positiveInteger("QDRANT_TIMEOUT_MS", 5_000), 30_000),
		),
		checkCompatibility: true,
	});
	let vectorSchema: QdrantVectorSchema;
	try {
		const ready = await new QdrantCollectionManager(qdrant, {
			collection: qdrantCollection,
			vectorSize: embeddingDimensions,
			distance: parseQdrantDistance(process.env.QDRANT_DISTANCE),
			expectSparse: embeddings.supportsSparse === true,
		}).ensure();
		vectorSchema = ready.vectorSchema;
	} catch (error) {
		await pool.end();
		throw error;
	}
	const ports: WorkerPorts = {
		documentAclProjection: new DocumentAclProjectionOperations(
			pool,
			new QdrantIngestWriteStore(qdrant, qdrantCollection, { vectorSchema }),
		),
		documentDelete: {
			transactions: new PostgresDocumentDeleteTransactions(pool),
			external: new DocumentDeleteExternalOperations(
				qdrant,
				qdrantCollection,
				remoteStorage ?? requiredEnvironment("DOCUMENT_STORAGE_ROOT"),
				pool,
			),
		},
		transactions: new PostgresGenerationCleanupTransactions(pool),
		generationCleanup: new QdrantGenerationCleanupStep(
			qdrant,
			qdrantCollection,
			{
				pool,
				objectStorage: derivedObjectStorage,
			},
		),
		async close() {
			await pool.end();
		},
	};
	const source = remoteStorage
		? new ObjectStorageDocumentIngestSource(
				remoteStorage,
				documentIngestConfig.maxUploadBytes,
			)
		: new LocalDocumentIngestSource(
				documentStorageRoot ?? requiredEnvironment("DOCUMENT_STORAGE_ROOT"),
				documentIngestConfig.maxUploadBytes,
			);
	const sourceLoader: ParseSourceLoader = async (input, signal) => {
		if (signal?.aborted) throw signal.reason;
		const prefix = "storage://";
		if (!input.sourceUri.startsWith(prefix)) {
			throw new Error("Parser source URI must use storage://");
		}
		const content = await source.load(input.sourceUri.slice(prefix.length));
		assertDocumentContentHash(content, input.contentHash);
		if (signal?.aborted) throw signal.reason;
		return content;
	};
	const liteParse = new LiteParseProvider({
		sourceLoader,
		ocrEnabled: enabledByDefault("LITEPARSE_OCR_ENABLED"),
		ocrLanguage: process.env.LITEPARSE_OCR_LANGUAGE?.trim(),
		timeoutMs: positiveInteger("LITEPARSE_TIMEOUT_MS", 120_000),
		maxConcurrency: positiveInteger("LITEPARSE_MAX_CONCURRENCY", 2),
	});
	const minerUProvider = configuredMinerUProvider();
	const minerUUrl = process.env.MINERU_SELF_HOSTED_URL?.trim();
	const minerU =
		minerUProvider === "302ai"
			? new MinerU302Provider({
					baseUrl:
						process.env.MINERU_302_BASE_URL?.trim() || "https://api.302.ai",
					sourceLoader,
					version: process.env.MINERU_VERSION?.trim() || "2.5",
					parseMethod: parseMethod(process.env.MINERU_MODE),
					headers: {
						authorization: `Bearer ${requiredEnvironment("MINERU_API_KEY")}`,
					},
				})
			: minerUUrl
				? new MinerUProvider({
						baseUrl: minerUUrl as string,
						sourceLoader,
						version: process.env.MINERU_VERSION?.trim() || "unknown",
						transport:
							process.env.MINERU_TRANSPORT?.trim().toLowerCase() === "tasks" ||
							process.env.MINERU_MODE?.trim().toLowerCase() === "async"
								? "tasks"
								: "file-parse",
						headers: process.env.MINERU_API_KEY?.trim()
							? {
									authorization: `Bearer ${process.env.MINERU_API_KEY.trim()}`,
								}
							: undefined,
					})
				: undefined;
	const pdfParser = new PdfDocumentParser({
		liteParse,
		minerU,
		pollIntervalMs: positiveInteger("PARSER_POLL_INTERVAL_MS", 250),
		maxWaitMs: positiveInteger("PARSER_MAX_WAIT_MS", 15 * 60_000),
		retryBackoffMs: parserRetryBackoff(),
		onProviderAttempt(attempt) {
			logger[
				attempt.outcome === "failed"
					? "error"
					: attempt.outcome === "retry"
						? "warn"
						: "info"
			]({
				event: "parser.provider.attempt",
				parser_request_id: attempt.requestId,
				document_id: attempt.documentId,
				provider_task_ref: attempt.providerTaskRef,
				provider_status: attempt.status,
				parser_provider: attempt.provider,
				parser_operation: attempt.operation,
				attempt: attempt.attempt,
				outcome: attempt.outcome,
				duration_ms: attempt.durationMs,
				error_code: attempt.errorCode,
				http_status: attempt.httpStatus,
				retry_delay_ms: attempt.retryDelayMs,
			});
		},
		onBudgetExhausted(observation) {
			logger.error({
				event: "parser.budget.exhausted",
				parser_request_id: observation.requestId,
				document_id: observation.documentId,
				parser_provider: observation.provider,
				error_code: "parser_budget_exhausted",
				automatic_retry: false,
				budget_ms: observation.budgetMs,
				elapsed_ms: observation.elapsedMs,
				poll_count: observation.pollCount,
				retry_count: observation.retryCount,
			});
		},
	});
	const figureCaptionConfig = ingestFigureCaptionConfigFromEnv(process.env);
	const figureCaptioner = figureCaptionConfig
		? new VlmFigureCaptioner(
				createAiProviderRegistry(figureCaptionConfig).model,
				undefined,
				{
					timeoutMs: figureCaptionConfig.timeoutMs,
					maxImageBytes: figureCaptionConfig.maxImageBytes,
				},
			)
		: undefined;
	ports.documentIngest = {
		transactions: new PostgresDocumentIngestTransactions(pool),
		external: new DocumentIngestStager(
			source,
			new PostgresDocumentIngestScope(pool),
			embeddings,
			new QdrantIngestWriteStore(qdrant, qdrantCollection, { vectorSchema }),
			pdfParser,
			undefined,
			new PostgresFigureAssetStore(pool, derivedObjectStorage),
			figureCaptioner,
			figureCaptionConfig
				? {
						maxFigures: figureCaptionConfig.maxFigures,
						timeoutMs: figureCaptionConfig.timeoutMs,
						maxConcurrency: figureCaptionConfig.maxConcurrency,
						maxImageBytes: figureCaptionConfig.maxImageBytes,
					}
				: undefined,
		),
	};
	return ports;
}

function parserRetryBackoff(): readonly number[] {
	const raw = process.env.PARSER_RETRY_BACKOFF_MS?.trim();
	if (!raw) return [2_000, 5_000, 15_000, 30_000];
	const values = raw.split(",").map((value) => Number(value.trim()));
	if (
		values.length === 0 ||
		values.length > 8 ||
		values.some(
			(value) => !Number.isInteger(value) || value < 0 || value > 300_000,
		)
	) {
		throw new Error(
			"PARSER_RETRY_BACKOFF_MS must contain 1-8 comma-separated milliseconds",
		);
	}
	return values;
}

function parseMethod(value: string | undefined): "auto" | "ocr" | "txt" {
	const normalized = value?.trim().toLowerCase();
	return normalized === "ocr" || normalized === "txt" ? normalized : "auto";
}
