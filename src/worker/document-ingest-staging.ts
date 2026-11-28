import { createHash } from "node:crypto";
import type { ParsedFigureAsset } from "../core/contracts";
import type { DocumentIR } from "../core/document-ir";
import { buildDocumentContext } from "../core/document-ir/document-context";
import {
	buildIndexPayloads,
	type ChunkProfileName,
	captionFigureChunks,
	chunkDocument,
	type FigureCaptioner,
	type FigureCaptionMetrics,
	type FigureCaptionOptions,
	type IndexWritePayload,
	type IngestAclSnapshot,
	type IngestPointScope,
	ingestAclFingerprint,
	parseTextDocument,
} from "../core/ingest";
import {
	type ContextualRetrievalOptions,
	contextualRetrievalFromEnvironment,
} from "../core/ingest/contextual-retrieval";
import {
	type ParsePdfInput,
	parseDocxDocument,
	parseXlsxDocument,
} from "../core/parsing";
import type {
	EmbeddingProvider,
	SparseVector,
} from "../core/retrieval/embedding/provider";
import { resolveDocumentPolicy } from "../lib/server/document-policy.mjs";
import type { DocumentIngestJob } from "./contracts";
import { WorkerTaskError } from "./errors";
import type {
	DocumentIngestExternalPort,
	DocumentIngestProgress,
	DocumentIngestStageResult,
} from "./ports";

const CHUNK_PROFILES = new Set<ChunkProfileName>([
	"precise",
	"balanced",
	"narrative",
	"table_heavy",
]);
const CANCELLABLE_EMBEDDING_BATCH_SIZE = 16;

export interface DocumentIngestSourcePort {
	load(storageKey: string): Promise<Uint8Array>;
}

export interface DocumentIngestScopeSnapshot {
	title: string;
	documentId: string;
	libraryId: string;
	libraryUuid: string;
	acl: IngestAclSnapshot;
}

export interface DocumentIngestScopePort {
	load(input: DocumentIngestJob): Promise<DocumentIngestScopeSnapshot>;
	assertContinuing?(input: DocumentIngestJob): Promise<void>;
}

export interface DocumentIngestVectorStore {
	stage(input: {
		records: IndexWritePayload[];
		vectors: number[][];
		sparseVectors?: SparseVector[];
		scope: IngestPointScope;
		beforeBatch?: () => Promise<void>;
	}): Promise<number>;
	setVisibility(
		scope: IngestPointScope,
		visibility: "active" | "inactive",
	): Promise<number>;
}

export interface FigureAssetStorePort {
	persist(input: {
		organizationId: string;
		workspaceId: string;
		libraryUuid: string;
		documentId: string;
		documentVersionId: string;
		generationId: string;
		assets: readonly ParsedFigureAsset[];
	}): Promise<ReadonlySet<string>>;
}

export interface PdfParserPort {
	parse(input: ParsePdfInput): Promise<DocumentIR>;
	parseWithAssets?(
		input: ParsePdfInput,
	): Promise<{ document: DocumentIR; figureAssets: ParsedFigureAsset[] }>;
}

export class DocumentIngestStager implements DocumentIngestExternalPort {
	constructor(
		private readonly source: DocumentIngestSourcePort,
		private readonly scopes: DocumentIngestScopePort,
		private readonly embeddings: EmbeddingProvider,
		private readonly qdrant: DocumentIngestVectorStore,
		private readonly pdfParser?: PdfParserPort,
		private readonly contextualRetrieval: ContextualRetrievalOptions = contextualRetrievalFromEnvironment(
			process.env,
		),
		private readonly figureAssets?: FigureAssetStorePort,
		private readonly figureCaptioner?: FigureCaptioner,
		private readonly figureCaptionOptions?: Omit<
			FigureCaptionOptions,
			"captioner" | "beforeFigure"
		>,
	) {}

	async stageDocument(
		input: DocumentIngestJob,
		onProgress?: (progress: DocumentIngestProgress) => Promise<void>,
	): Promise<DocumentIngestStageResult> {
		const format = supportedFormat(input);
		const [content, snapshot] = await Promise.all([
			this.source.load(input.payload.storage_key),
			this.scopes.load(input),
		]);
		await this.assertContinuing(input);
		assertDocumentContentHash(content, input.payload.content_hash);
		await onProgress?.({ stage: "parsing", percent: 15 });
		const { document, figureAssets } = await this.parseDocumentWithAssets(
			input,
			snapshot,
			content,
			format,
		);
		await this.assertContinuing(input);
		if (figureAssets.length > 0 && this.figureAssets) {
			const persistedIds = await this.figureAssets.persist({
				organizationId: input.organizationId,
				workspaceId: input.workspaceId,
				libraryUuid: snapshot.libraryUuid,
				documentId: input.payload.document_id,
				documentVersionId: input.payload.document_version_id,
				generationId: input.payload.generation_id,
				assets: figureAssets,
			});
			for (const node of document.nodes) {
				if (
					node.type === "figure" &&
					node.figure_id &&
					persistedIds.has(node.figure_id)
				) {
					node.meta = { ...node.meta, has_figure_asset: true };
				}
			}
			await this.assertContinuing(input);
		}
		const requestedProfile = input.payload.document_profile as ChunkProfileName;
		const profileName = CHUNK_PROFILES.has(requestedProfile)
			? requestedProfile
			: input.payload.document_profile === "auto"
				? undefined
				: (resolveDocumentPolicy({
						documentProfile: input.payload.document_profile,
					}).chunk_profile as ChunkProfileName);
		await onProgress?.({ stage: "chunking", percent: 45 });
		const chunks = await chunkDocument(document, {
			profileName,
			contextualRetrieval: this.contextualRetrieval,
		});
		if (chunks.length === 0) {
			throw new WorkerTaskError(
				"Document parser produced no indexable chunks",
				"document_ingest_empty",
				"permanent",
			);
		}
		await this.assertContinuing(input);
		let figureCaptionMetrics: FigureCaptionMetrics | undefined;
		if (
			input.payload.figure_caption_enabled === true &&
			figureAssets.length > 0
		) {
			figureCaptionMetrics = await captionFigureChunks(
				document,
				chunks,
				figureAssets,
				{
					...this.figureCaptionOptions,
					captioner: this.figureCaptioner,
					beforeFigure: () => this.assertContinuing(input),
				},
			);
			await this.assertContinuing(input);
		}
		const scope = pointScope(input, snapshot);
		const records = buildIndexPayloads(chunks, {
			documentId: snapshot.documentId,
			documentVersionId: input.payload.document_version_id,
			generationId: input.payload.generation_id,
			libraryId: snapshot.libraryId,
			organizationId: input.organizationId,
			workspaceId: input.workspaceId,
			filename: input.payload.filename,
			lifecycleVisibility: "staging",
			document,
		});
		const vectors: number[][] = [];
		const sparseVectors: SparseVector[] = [];
		let hasSparseVectors = false;
		await onProgress?.({ stage: "embedding", percent: 60 });
		if (this.embeddings.embedDocumentChunks) {
			await this.assertContinuing(input);
			const grouped = await this.embeddings.embedDocumentChunks(
				records.map((record) => record.embed_text),
			);
			if (grouped.length !== records.length) {
				throw new Error(
					"document embedding provider returned an unexpected vector count",
				);
			}
			vectors.push(...grouped);
		} else if (this.embeddings.embedTextsWithSparse) {
			hasSparseVectors = this.embeddings.supportsSparse === true;
			for (
				let offset = 0;
				offset < records.length;
				offset += CANCELLABLE_EMBEDDING_BATCH_SIZE
			) {
				await this.assertContinuing(input);
				const batch = await this.embeddings.embedTextsWithSparse(
					records
						.slice(offset, offset + CANCELLABLE_EMBEDDING_BATCH_SIZE)
						.map((record) => record.embed_text),
				);
				for (const item of batch) {
					vectors.push(item.dense);
					if (hasSparseVectors) {
						sparseVectors.push(item.sparse ?? { indices: [], values: [] });
					}
				}
			}
		} else {
			for (
				let offset = 0;
				offset < records.length;
				offset += CANCELLABLE_EMBEDDING_BATCH_SIZE
			) {
				await this.assertContinuing(input);
				vectors.push(
					...(await this.embeddings.embedTexts(
						records
							.slice(offset, offset + CANCELLABLE_EMBEDDING_BATCH_SIZE)
							.map((record) => record.embed_text),
					)),
				);
			}
		}
		await this.assertContinuing(input);
		await onProgress?.({ stage: "indexing", percent: 80 });
		const pointCount = await this.qdrant.stage({
			records,
			vectors,
			...(hasSparseVectors ? { sparseVectors } : {}),
			scope,
			beforeBatch: () => this.assertContinuing(input),
		});
		return {
			pointCount,
			chunkCount: records.filter(
				(record) =>
					record.record_type === "chunk" || record.record_type === "figure",
			).length,
			sectionCount: records.filter((record) => record.record_type === "section")
				.length,
			tableCount: records.filter(
				(record) =>
					record.record_type === "table" ||
					record.record_type === "table_summary",
			).length,
			parserBackend:
				String(document.parser_report.parser).trim() ||
				String(document.parser_report.backend).trim() ||
				format,
			parserReport: {
				...structuredClone(document.parser_report),
				metrics: {
					...structuredClone(document.parser_report.metrics),
					document_context: buildDocumentContext(document),
					...(figureCaptionMetrics
						? { figure_captioning: figureCaptionMetrics }
						: {}),
				},
			},
		};
	}

	async setGenerationVisibility(
		input: DocumentIngestJob,
		generationId: string,
		visibility: "active" | "inactive",
	): Promise<{ pointCount: number; aclFingerprint: string }> {
		const snapshot = await this.scopes.load(input);
		const scope = {
			...pointScope(input, snapshot),
			generationId,
		};
		const pointCount = await this.qdrant.setVisibility(scope, visibility);
		return {
			pointCount,
			aclFingerprint: ingestAclFingerprint(scope.acl),
		};
	}

	private async assertContinuing(input: DocumentIngestJob): Promise<void> {
		await this.scopes.assertContinuing?.(input);
	}

	private async parseDocumentWithAssets(
		input: DocumentIngestJob,
		snapshot: DocumentIngestScopeSnapshot,
		content: Uint8Array,
		format: SupportedFormat,
	): Promise<{ document: DocumentIR; figureAssets: ParsedFigureAsset[] }> {
		const source = `storage://${input.payload.storage_key}`;
		if (format === "txt" || format === "md" || format === "markdown") {
			return {
				document: parseTextDocument({
					documentId: snapshot.documentId,
					libraryId: snapshot.libraryId,
					filename: input.payload.filename,
					contentHash: input.payload.content_hash,
					content,
					source,
					sourceFormat: format,
				}),
				figureAssets: [],
			};
		}
		if (format === "docx") {
			return {
				document: await parseDocxDocument({
					documentId: snapshot.documentId,
					libraryId: snapshot.libraryId,
					filename: input.payload.filename,
					title: snapshot.title,
					contentHash: input.payload.content_hash,
					content,
					source,
				}),
				figureAssets: [],
			};
		}
		if (format === "xlsx") {
			return {
				document: await parseXlsxDocument({
					documentId: snapshot.documentId,
					libraryId: snapshot.libraryId,
					filename: input.payload.filename,
					title: snapshot.title,
					contentHash: input.payload.content_hash,
					content,
					source,
				}),
				figureAssets: [],
			};
		}
		if (!this.pdfParser) {
			throw new WorkerTaskError(
				"PDF ParserProvider runtime is not configured",
				"parser_provider_unavailable",
				"permanent",
			);
		}
		const parseInput: ParsePdfInput = {
			input: {
				documentId: snapshot.documentId,
				filename: input.payload.filename,
				mimeType: input.payload.content_type,
				contentHash: input.payload.content_hash,
				sourceUri: source,
			},
			libraryId: snapshot.libraryId,
			title: snapshot.title,
			idempotencyKey: input.idempotencyKey,
			requestId: input.jobId,
			policy: {
				parsePreference: parsePreference(input.payload.parse_preference),
				scanHandling: scanHandling(input.payload.scan_handling),
			},
			assertContinuing: () => this.assertContinuing(input),
		};
		if (this.pdfParser.parseWithAssets) {
			return this.pdfParser.parseWithAssets(parseInput);
		}
		return {
			document: await this.pdfParser.parse(parseInput),
			figureAssets: [],
		};
	}
}

function pointScope(
	input: DocumentIngestJob,
	snapshot: DocumentIngestScopeSnapshot,
): IngestPointScope {
	return {
		organizationId: input.organizationId,
		workspaceId: input.workspaceId,
		libraryId: snapshot.libraryId,
		documentId: snapshot.documentId,
		documentVersionId: input.payload.document_version_id,
		generationId: input.payload.generation_id,
		title: snapshot.title,
		acl: snapshot.acl,
	};
}

type SupportedFormat = "txt" | "md" | "markdown" | "pdf" | "docx" | "xlsx";

function supportedFormat(input: DocumentIngestJob): SupportedFormat {
	const contentType = input.payload.content_type
		.split(";", 1)[0]
		?.trim()
		.toLowerCase();
	const filename = input.payload.filename.toLowerCase();
	const format: SupportedFormat | null = filename.endsWith(".markdown")
		? "markdown"
		: filename.endsWith(".md")
			? "md"
			: filename.endsWith(".txt")
				? "txt"
				: filename.endsWith(".pdf")
					? "pdf"
					: filename.endsWith(".docx")
						? "docx"
						: filename.endsWith(".xlsx")
							? "xlsx"
							: null;
	const validContentType =
		(format === "txt" && contentType === "text/plain") ||
		((format === "md" || format === "markdown") &&
			["text/markdown", "text/x-markdown", "text/plain"].includes(
				contentType,
			)) ||
		(format === "pdf" && contentType === "application/pdf") ||
		(format === "docx" &&
			contentType ===
				"application/vnd.openxmlformats-officedocument.wordprocessingml.document") ||
		(format === "xlsx" &&
			contentType ===
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
	const validQueue =
		(format === "pdf" &&
			(input.payload.queue_class === "auto" ||
				input.payload.queue_class === "mineru")) ||
		(format !== "pdf" && input.payload.queue_class === "local");
	if (!format || !validContentType || !validQueue) {
		throw new WorkerTaskError(
			"DBOS ingest does not support this format, content type, or queue class",
			"dbos_ingest_format_not_enabled",
			"permanent",
		);
	}
	return format;
}

function parsePreference(value: string): "auto" | "quality" {
	return value === "quality" ? "quality" : "auto";
}

function scanHandling(value: string): "auto" | "force_ocr" | "disabled" {
	return value === "force_ocr" || value === "disabled" ? value : "auto";
}

export function assertDocumentContentHash(
	content: Uint8Array,
	expected: string,
): void {
	const actual = createHash("sha256").update(content).digest("hex");
	const normalized = expected
		.trim()
		.toLowerCase()
		.replace(/^sha256:/, "");
	if (!/^[a-f0-9]{64}$/.test(normalized) || actual !== normalized) {
		throw new WorkerTaskError(
			"Document source hash does not match the queued version",
			"document_content_hash_mismatch",
			"permanent",
		);
	}
}
