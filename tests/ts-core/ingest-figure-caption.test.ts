import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { LanguageModel } from "ai";

import {
	hasIngestFigureCaptionConfig,
	ingestFigureCaptionConfigFromEnv,
} from "../../src/core/ai/provider-registry";
import type { ParsedFigureAsset } from "../../src/core/contracts";
import {
	DocumentIRSchema,
	ParserReportSchema,
} from "../../src/core/document-ir";
import {
	buildIndexPayloads,
	captionFigureChunks,
	chunkDocument,
	type FigureCaptioner,
	type IndexWritePayload,
	MAX_FIGURE_CAPTION_CHARS,
	normalizeFigureCaption,
	VlmFigureCaptioner,
} from "../../src/core/ingest";
import { mapQdrantHitToInternalCitation } from "../../src/core/retrieval/citation-mapper";
import { DefaultRetrievalService } from "../../src/core/retrieval/retrieval-service";
import type { DocumentIngestJob } from "../../src/worker/contracts";
import {
	type DocumentIngestScopePort,
	DocumentIngestStager,
} from "../../src/worker/document-ingest-staging";
import { WorkerTaskError } from "../../src/worker/errors";

const PNG_BYTES = Uint8Array.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
]);

function sampleDocumentWithFigures(count: number) {
	const report = ParserReportSchema.parse({
		source_format: "pdf",
		parser: "mineru",
		backend: "mineru-http",
		parser_version: "test",
		mode: "structured",
	});
	const nodes = Array.from({ length: count }, (_, index) => ({
		id: `fig-node-${index + 1}`,
		type: "figure" as const,
		page_start: index + 1,
		page_end: index + 1,
		figure_id: `doc:figure:${index + 1}`,
		text: `图 ${index + 1} 原始图注`,
	}));
	const document = DocumentIRSchema.parse({
		id: "rag-document",
		library_id: "rag-library",
		source: "storage://documents/report.pdf",
		source_format: "pdf",
		title: "Quarterly Charts",
		filename: "report.pdf",
		content_hash: "abc123",
		nodes,
		parser_report: report,
	});
	const assets: ParsedFigureAsset[] = Array.from({ length: count }, (_, i) => ({
		figureId: `doc:figure:${i + 1}`,
		bytes: PNG_BYTES,
		mimeType: "image/png",
		extension: "png",
		pageStart: i + 1,
		pageEnd: i + 1,
	}));
	return { document, assets };
}

test("ingestFigureCaptionConfigFromEnv resolves deployment VLM env independently of VLM_ENABLED", () => {
	assert.equal(ingestFigureCaptionConfigFromEnv({}), null);
	assert.equal(hasIngestFigureCaptionConfig({}), false);

	const inherited = ingestFigureCaptionConfigFromEnv({
		LLM_API_KEY: "sk-primary",
		LLM_BASE_URL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		VLM_MODEL: "qwen3.8-flash",
		VLM_ENABLE_THINKING: "false",
	});
	assert.ok(inherited);
	assert.equal(inherited.chatModel, "qwen3.8-flash");
	assert.equal(inherited.apiKey, "sk-primary");
	assert.equal(
		inherited.baseUrl,
		"https://dashscope.aliyuncs.com/compatible-mode/v1",
	);
	assert.equal(inherited.enableThinking, false);
	assert.equal(inherited.maxFigures, 20);
	assert.equal(inherited.timeoutMs, 15_000);
	assert.equal(inherited.maxConcurrency, 2);
	assert.equal(
		hasIngestFigureCaptionConfig({
			LLM_API_KEY: "sk-primary",
			VLM_MODEL: "qwen3.8-flash",
		}),
		true,
	);

	const dedicated = ingestFigureCaptionConfigFromEnv({
		VLM_MODEL: "qwen3-vl-plus",
		VLM_BASE_URL: "https://vlm.internal.local/v1",
		VLM_API_KEY: "sk-vlm-dedicated",
		INGEST_FIGURE_CAPTION_MAX_FIGURES: "12",
		INGEST_FIGURE_CAPTION_TIMEOUT_MS: "9000",
		INGEST_FIGURE_CAPTION_MAX_CONCURRENCY: "3",
		VLM_MAX_IMAGE_BYTES: "2097152",
	});
	assert.ok(dedicated);
	assert.equal(dedicated.apiKey, "sk-vlm-dedicated");
	assert.equal(dedicated.baseUrl, "https://vlm.internal.local/v1");
	assert.equal(dedicated.maxFigures, 12);
	assert.equal(dedicated.timeoutMs, 9_000);
	assert.equal(dedicated.maxConcurrency, 3);
	assert.equal(dedicated.maxImageBytes, 2_097_152);

	// Missing credentials when VLM_MODEL is set fails closed in config, non-throwing in health probe.
	assert.throws(() =>
		ingestFigureCaptionConfigFromEnv({ VLM_MODEL: "qwen3.8-flash" }),
	);
	assert.equal(
		hasIngestFigureCaptionConfig({ VLM_MODEL: "qwen3.8-flash" }),
		false,
	);
});

test("normalizeFigureCaption collapses whitespace and safely bounds to 600 chars without broken surrogates", () => {
	assert.equal(normalizeFigureCaption("   \n\t  "), null);
	const long = `${"a".repeat(MAX_FIGURE_CAPTION_CHARS - 1)}😀tail`;
	const normalized = normalizeFigureCaption(long);
	assert.ok(normalized);
	assert.ok(normalized.length <= MAX_FIGURE_CAPTION_CHARS);
	assert.equal(/[\uD800-\uDBFF]$/u.test(normalized), false);
});

test("captionFigureChunks attaches bounded captions, honors maxFigures cap, and leaves original body untouched", async () => {
	const { document, assets } = sampleDocumentWithFigures(3);
	const chunks = await chunkDocument(document);
	const seenIds: string[] = [];
	const metrics = await captionFigureChunks(document, chunks, assets, {
		maxFigures: 2,
		maxConcurrency: 2,
		captioner: {
			async captionFigure(input) {
				seenIds.push(input.figureId);
				return `  折线图 ${input.figureId}：Q4 同比增长 28%，峰值 420 万元。 ${"细节".repeat(400)}`;
			},
		},
	});

	assert.deepEqual(metrics, {
		enabled: true,
		configured: true,
		eligible: 3,
		captioned: 2,
		skipped: 1,
		failed: 0,
		circuit_broken: false,
	});
	assert.equal(seenIds.length, 2);

	const payloads = buildIndexPayloads(chunks, {
		documentId: "rag-document",
		documentVersionId: "10000000-0000-4000-8000-000000000005",
		generationId: "10000000-0000-4000-8000-000000000006",
		libraryId: "rag-library",
		organizationId: "10000000-0000-4000-8000-000000000002",
		workspaceId: "10000000-0000-4000-8000-000000000003",
		filename: "report.pdf",
		document,
	});
	const figurePayloads = payloads.filter(
		(record) => record.record_type === "figure",
	);
	assert.equal(figurePayloads.length, 3);
	const captionedPayloads = figurePayloads.filter(
		(record) => record.figure_caption !== undefined,
	);
	assert.equal(captionedPayloads.length, 2);
	for (const payload of captionedPayloads) {
		assert.ok(
			(payload.figure_caption?.length ?? 0) <= MAX_FIGURE_CAPTION_CHARS,
		);
		assert.match(payload.embed_text, /Q4 同比增长 28%/);
		assert.doesNotMatch(payload.body ?? "", /Q4 同比增长 28%/);
		assert.doesNotMatch(payload.text, /Q4 同比增长 28%/);
	}
	const uncaptioned = figurePayloads.find(
		(record) => record.figure_id === "doc:figure:3",
	);
	assert.equal(uncaptioned?.figure_caption, undefined);
});

test("captionFigureChunks skips oversized images without tripping circuit breaker, and trips after 3 consecutive failures", async () => {
	const { document, assets } = sampleDocumentWithFigures(6);
	// Make figure 1 oversized (> 65536 min clamp -> set 70000 bytes with maxImageBytes=65536)
	assets[0] = { ...assets[0], bytes: new Uint8Array(70_000) };
	const chunks = await chunkDocument(document);
	let calls = 0;
	const metrics = await captionFigureChunks(document, chunks, assets, {
		maxConcurrency: 1,
		maxImageBytes: 65_536,
		circuitBreakerThreshold: 3,
		captioner: {
			async captionFigure() {
				calls += 1;
				throw new Error("vlm upstream 503");
			},
		},
	});
	assert.equal(calls, 3);
	assert.deepEqual(metrics, {
		enabled: true,
		configured: true,
		eligible: 6,
		captioned: 0,
		skipped: 3, // 1 oversized + 2 after circuit breaker
		failed: 3,
		circuit_broken: true,
	});
});

test("captionFigureChunks fails open on timeout but rethrows cooperative cancellation from beforeFigure", async () => {
	const { document, assets } = sampleDocumentWithFigures(2);
	const chunks = await chunkDocument(document);
	const timeoutMetrics = await captionFigureChunks(document, chunks, assets, {
		timeoutMs: 1_000,
		maxConcurrency: 1,
		captioner: {
			async captionFigure({ signal }) {
				return new Promise<string | null>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				});
			},
		},
	});
	assert.equal(timeoutMetrics.failed, 2);
	assert.equal(timeoutMetrics.captioned, 0);

	// Cancellation must propagate immediately and not be swallowed.
	const { document: doc2, assets: assets2 } = sampleDocumentWithFigures(2);
	const chunks2 = await chunkDocument(doc2);
	let checks = 0;
	await assert.rejects(
		() =>
			captionFigureChunks(doc2, chunks2, assets2, {
				maxConcurrency: 1,
				beforeFigure: async () => {
					checks += 1;
					if (checks === 2) {
						throw new WorkerTaskError(
							"cancelled",
							"job_cancelled",
							"cancelled",
						);
					}
				},
				captioner: {
					async captionFigure() {
						return "柱状图摘要";
					},
				},
			}),
		(error: unknown) =>
			error instanceof WorkerTaskError && error.code === "job_cancelled",
	);
});

test("retrieval uses figure_caption for rerank and lexical scoring without affecting dedup or leaking into citations", async () => {
	const rerankDocs: string[] = [];
	const figureCaption =
		"堆叠柱状图：2025 年华东区云服务营收 3.8 亿元，同比增幅 41%。";
	const sharedProse =
		"本章节回顾公司年度业务表现与主要财务指标结构分析，涵盖核心区域收入增长来源与重点客户拓展情况，用于评估季度经营质量与中长期增长动能。";
	const hits = [
		{
			id: "pt-prose",
			score: 0.72,
			dense_score: 0.72,
			payload: {
				library_id: "lib-1",
				doc_id: "doc-1",
				title: "Annual Report",
				chunk_index: 0,
				text: sharedProse,
				body: sharedProse,
				record_type: "chunk" as const,
				record_id: "chk:doc-1:0",
				document_version_id: "ver-1",
				generation_id: "gen-1",
				tenant_id: "org-1",
				workspace_id: "ws-1",
				acl_scope: "workspace" as const,
			},
		},
		{
			id: "pt-fig",
			score: 0.65,
			dense_score: 0.65,
			payload: {
				library_id: "lib-1",
				doc_id: "doc-1",
				title: "Annual Report",
				chunk_index: 1,
				text: "图 4 区域营收分布",
				body: "图 4 区域营收分布",
				figure_caption: figureCaption,
				record_type: "figure" as const,
				record_id: "chk:doc-1:1",
				figure_id: "doc-1:figure:4",
				document_version_id: "ver-1",
				generation_id: "gen-1",
				tenant_id: "org-1",
				workspace_id: "ws-1",
				acl_scope: "workspace" as const,
			},
		},
	];
	const service = new DefaultRetrievalService(
		{
			async embedQuery() {
				return [1, 0];
			},
			async embedTexts() {
				return [[1, 0]];
			},
		},
		{
			async search() {
				return hits;
			},
			async listCorpus() {
				return hits;
			},
		},
		{
			async rerank(request) {
				rerankDocs.push(...request.documents);
				return request.documents.map((doc, index) => ({
					index,
					score: doc.includes("3.8 亿元") ? 0.94 : 0.45,
				}));
			},
		},
		{
			hybridEnabled: false,
			rerankEnabled: true,
			rerankTopK: 10,
			bm25TopK: 10,
			rrfK: 60,
		},
	);

	const result = await service.retrieve({
		query: "2025 年华东区云服务营收多少？",
		libraryId: "lib-1",
		scope: {
			organizationId: "org-1",
			workspaceId: "ws-1",
			libraryIds: ["lib-1"],
			principalIds: ["u-1"],
			groupIds: [],
			activeGenerationIds: ["gen-1"],
		},
		topK: 5,
	});

	assert.equal(rerankDocs.length, 2);
	assert.ok(rerankDocs[1]?.includes(figureCaption));
	assert.equal(result.citations[0]?.id, "pt-fig");
	assert.equal(result.citations[0]?.body, "图 4 区域营收分布");
	assert.equal(result.citations[0]?.text, "图 4 区域营收分布");
	assert.equal(result.citations[0]?.snippet, "图 4 区域营收分布");
	assert.equal("figure_caption" in result.citations[0], false);
	// Direct mapper check confirms isolation too.
	const mapped = mapQdrantHitToInternalCitation(hits[1], 1);
	assert.equal(mapped.body, "图 4 区域营收分布");
	assert.equal("figure_caption" in mapped, false);
});

test("DocumentIngestStager runs figure captioning only when enabled (regardless of parse_preference) and degrades cleanly when unconfigured", async () => {
	const pdf = new Uint8Array([37, 80, 68, 70, 45, 49]);
	const hash = `sha256:${createHash("sha256").update(pdf).digest("hex")}`;
	const { document, assets } = sampleDocumentWithFigures(1);
	const scope: DocumentIngestScopePort = {
		async load() {
			return {
				title: "Quarterly Charts",
				documentId: "rag-document",
				libraryId: "rag-library",
				libraryUuid: "10000000-0000-4000-8000-000000000007",
				acl: { scope: "workspace", principalIds: [], groupIds: [] },
			};
		},
	};
	const baseJob = (
		figureCaptionEnabled: boolean,
		parsePreference = "auto",
	): DocumentIngestJob => ({
		jobId: "10000000-0000-4000-8000-000000000001",
		organizationId: "10000000-0000-4000-8000-000000000002",
		workspaceId: "10000000-0000-4000-8000-000000000003",
		documentVersionId: "10000000-0000-4000-8000-000000000005",
		idempotencyKey: "document.ingest:test",
		type: "document.ingest",
		payload: {
			document_id: "10000000-0000-4000-8000-000000000004",
			document_version_id: "10000000-0000-4000-8000-000000000005",
			generation_id: "10000000-0000-4000-8000-000000000006",
			library_id: "rag-library",
			storage_key: "documents/report.pdf",
			content_hash: hash,
			filename: "report.pdf",
			content_type: "application/pdf",
			document_profile: "auto",
			scan_handling: "auto",
			parse_preference: parsePreference,
			figure_caption_enabled: figureCaptionEnabled,
			ingest_policy_version: 1,
			queue_class: "auto",
		},
	});

	let calls = 0;
	const captioner: FigureCaptioner = {
		async captionFigure() {
			calls += 1;
			return "柱状图：2025 Q4 毛利率 62.4%。";
		},
	};
	let stagedRecords: IndexWritePayload[] = [];
	const makeStager = (injectedCaptioner?: FigureCaptioner) =>
		new DocumentIngestStager(
			{
				async load() {
					return pdf;
				},
			},
			scope,
			{
				async embedQuery() {
					return [1, 0];
				},
				async embedTexts(texts) {
					return texts.map(() => [1, 0]);
				},
			},
			{
				async stage(input) {
					stagedRecords = input.records;
					return input.records.length;
				},
				async setVisibility() {
					return 1;
				},
			},
			{
				async parse() {
					return structuredClone(document);
				},
				async parseWithAssets() {
					return { document: structuredClone(document), figureAssets: assets };
				},
			},
			{ enabled: false },
			undefined,
			injectedCaptioner,
		);

	// 1. Disabled by default: captioner is never called and metrics omitted.
	const disabledResult = await makeStager(captioner).stageDocument(
		baseJob(false),
	);
	assert.equal(calls, 0);
	assert.equal(
		(disabledResult.parserReport.metrics as Record<string, unknown>)
			.figure_captioning,
		undefined,
	);
	assert.equal(
		stagedRecords.find((r) => r.record_type === "figure")?.figure_caption,
		undefined,
	);

	// 2. Enabled with quality parse_preference captions figure and keeps original body isolated.
	const enabledResult = await makeStager(captioner).stageDocument(
		baseJob(true, "quality"),
	);
	assert.equal(calls, 1);
	assert.deepEqual(
		(enabledResult.parserReport.metrics as Record<string, unknown>)
			.figure_captioning,
		{
			enabled: true,
			configured: true,
			eligible: 1,
			captioned: 1,
			skipped: 0,
			failed: 0,
			circuit_broken: false,
		},
	);
	const figRecord = stagedRecords.find((r) => r.record_type === "figure");
	assert.equal(figRecord?.figure_caption, "柱状图：2025 Q4 毛利率 62.4%。");
	assert.match(figRecord?.embed_text ?? "", /毛利率 62\.4%/);
	assert.equal(figRecord?.body, "图 1 原始图注");

	// 3. Enabled without configured VLM: succeeds cleanly with configured=false metrics.
	const unconfiguredResult = await makeStager(undefined).stageDocument(
		baseJob(true),
	);
	assert.deepEqual(
		(unconfiguredResult.parserReport.metrics as Record<string, unknown>)
			.figure_captioning,
		{
			enabled: true,
			configured: false,
			eligible: 1,
			captioned: 0,
			skipped: 1,
			failed: 0,
			circuit_broken: false,
		},
	);
});

test("VlmFigureCaptioner delegates to executor with multimodal payload and skips oversized bytes", async () => {
	let receivedMediaType = "";
	const captioner = new VlmFigureCaptioner(
		{} as LanguageModel,
		async (request) => {
			const content = request.messages[0]?.content;
			if (Array.isArray(content)) {
				const filePart = content.find((part) => part.type === "file");
				if (filePart && filePart.type === "file") {
					receivedMediaType = filePart.mediaType;
				}
			}
			return { text: "  流程图：提交审批 -> 风控复核 -> 归档。  " };
		},
		{ maxImageBytes: 65_536 },
	);
	const caption = await captioner.captionFigure({
		figureId: "doc:figure:1",
		documentTitle: "审批手册",
		sectionPath: "流程说明",
		pageStart: 3,
		existingCaption: "图 1 审批流",
		imageBytes: PNG_BYTES,
		mimeType: "image/png",
		signal: new AbortController().signal,
	});
	assert.equal(receivedMediaType, "image/png");
	assert.equal(caption, "流程图：提交审批 -> 风控复核 -> 归档。");

	const oversized = await captioner.captionFigure({
		figureId: "doc:figure:2",
		documentTitle: "审批手册",
		sectionPath: null,
		pageStart: null,
		existingCaption: null,
		imageBytes: new Uint8Array(70_000),
		mimeType: "image/png",
		signal: new AbortController().signal,
	});
	assert.equal(oversized, null);
});
