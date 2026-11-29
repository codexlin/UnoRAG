import { generateText, type LanguageModel, type ModelMessage } from "ai";

import { getPrompt, promptSpanAttributes } from "@/core/ai/prompt-registry";
import type { ParsedFigureAsset } from "@/core/contracts";
import type { Chunk, DocumentIR } from "@/core/document-ir";
import { metadataOnlyAiTelemetry } from "@/lib/observability/ai-telemetry";
import { withActiveSpan } from "@/lib/observability/tracing";

export const MAX_FIGURE_CAPTION_CHARS = 600;
const DEFAULT_MAX_FIGURES = 20;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_TOKENS = 320;
const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 3;

export type FigureCaptionInput = Readonly<{
	figureId: string;
	documentTitle: string;
	sectionPath: string | null;
	pageStart: number | null;
	existingCaption: string | null;
	imageBytes: Uint8Array;
	mimeType: string;
	signal: AbortSignal;
}>;

export interface FigureCaptioner {
	captionFigure(input: FigureCaptionInput): Promise<string | null>;
}

export interface FigureCaptionExecutorRequest {
	model: LanguageModel;
	instructions: string;
	messages: ModelMessage[];
	temperature: number;
	maxOutputTokens: number;
	abortSignal: AbortSignal;
}

export type FigureCaptionExecutor = (
	request: FigureCaptionExecutorRequest,
) => Promise<{ text: string }>;

export interface VlmFigureCaptionerOptions {
	timeoutMs?: number;
	maxOutputTokens?: number;
	maxImageBytes?: number;
}

export type FigureCaptionMetrics = {
	enabled: boolean;
	configured: boolean;
	eligible: number;
	captioned: number;
	skipped: number;
	failed: number;
	circuit_broken: boolean;
};

export type FigureCaptionOptions = {
	captioner?: FigureCaptioner;
	maxFigures?: number;
	timeoutMs?: number;
	maxConcurrency?: number;
	maxImageBytes?: number;
	circuitBreakerThreshold?: number;
	beforeFigure?: () => Promise<void>;
};

export function normalizeFigureCaption(raw: string): string | null {
	const collapsed = raw.replace(/\s+/gu, " ").trim();
	if (!collapsed) return null;
	const bounded = collapsed
		.slice(0, MAX_FIGURE_CAPTION_CHARS)
		.replace(/[\uD800-\uDBFF]$/u, "")
		.trim();
	return bounded || null;
}

async function defaultFigureCaptionExecutor(
	request: FigureCaptionExecutorRequest,
): Promise<{ text: string }> {
	const result = await generateText({
		model: request.model,
		maxRetries: 0,
		instructions: request.instructions,
		messages: request.messages,
		temperature: request.temperature,
		maxOutputTokens: request.maxOutputTokens,
		abortSignal: request.abortSignal,
		experimental_telemetry: metadataOnlyAiTelemetry("unorag.figure_caption"),
	});
	return { text: result.text };
}

export class VlmFigureCaptioner implements FigureCaptioner {
	private readonly timeoutMs: number;
	private readonly maxOutputTokens: number;
	readonly maxImageBytes: number;

	constructor(
		private readonly model: LanguageModel,
		private readonly executor: FigureCaptionExecutor = defaultFigureCaptionExecutor,
		options: VlmFigureCaptionerOptions = {},
	) {
		this.timeoutMs = boundedInteger(
			options.timeoutMs,
			DEFAULT_TIMEOUT_MS,
			1_000,
			60_000,
		);
		this.maxOutputTokens = boundedInteger(
			options.maxOutputTokens,
			DEFAULT_MAX_OUTPUT_TOKENS,
			64,
			1_024,
		);
		this.maxImageBytes = boundedInteger(
			options.maxImageBytes,
			DEFAULT_MAX_IMAGE_BYTES,
			65_536,
			10 * 1024 * 1024,
		);
	}

	async captionFigure(input: FigureCaptionInput): Promise<string | null> {
		if (input.signal.aborted) throw input.signal.reason;
		if (
			input.imageBytes.byteLength === 0 ||
			input.imageBytes.byteLength > this.maxImageBytes
		) {
			return null;
		}
		const prompt = getPrompt("figure_caption");
		const contextLines = [
			input.documentTitle.trim()
				? `文档标题：${input.documentTitle.trim()}`
				: "",
			input.sectionPath?.trim() ? `章节路径：${input.sectionPath.trim()}` : "",
			input.pageStart != null ? `所在页码：第 ${input.pageStart} 页` : "",
			input.existingCaption?.trim()
				? `原文图注或上下文：\n${input.existingCaption.trim().slice(0, 600)}`
				: "",
			"请仅依据图片中的可见信息输出简洁、客观的检索摘要。",
		]
			.filter(Boolean)
			.join("\n");

		const messages: ModelMessage[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: contextLines },
					{
						type: "file",
						data: input.imageBytes,
						mediaType: input.mimeType,
					},
				],
			},
		];

		const timeoutController = new AbortController();
		const operationSignal = AbortSignal.any([
			input.signal,
			timeoutController.signal,
		]);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const raw = await withActiveSpan(
				"unorag.ai.figure_caption",
				{
					"gen_ai.operation.name": "chat",
					"langfuse.observation.type": "chain",
					"langfuse.observation.metadata.capture_content": false,
					...promptSpanAttributes(prompt),
				},
				() =>
					Promise.race([
						this.executor({
							model: this.model,
							instructions: prompt.text,
							messages,
							temperature: 0,
							maxOutputTokens: this.maxOutputTokens,
							abortSignal: operationSignal,
						}),
						new Promise<never>((_, reject) => {
							timer = setTimeout(() => {
								const error = new Error(
									`Figure captioning timed out after ${this.timeoutMs}ms`,
								);
								timeoutController.abort(error);
								reject(error);
							}, this.timeoutMs);
						}),
					]),
			);
			return normalizeFigureCaption(raw.text);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}

/**
 * Generates retrieval-only visual captions for figure chunks that have matching
 * parsed figure image assets. Fail-open per figure with a per-document circuit
 * breaker so VLM outages never fail document ingestion; cooperative cancellation
 * errors thrown by `beforeFigure` always propagate immediately.
 */
export async function captionFigureChunks(
	document: DocumentIR,
	chunks: Chunk[],
	figureAssets: readonly ParsedFigureAsset[],
	options: FigureCaptionOptions = {},
): Promise<FigureCaptionMetrics> {
	const assetsById = new Map<string, ParsedFigureAsset>();
	for (const asset of figureAssets) {
		if (!assetsById.has(asset.figureId)) {
			assetsById.set(asset.figureId, asset);
		}
	}
	const chunksByFigureId = new Map<string, Chunk[]>();
	const orderedFigureIds: string[] = [];
	for (const chunk of chunks) {
		const figureId = chunk.figure_id?.trim();
		if (!figureId || !assetsById.has(figureId)) continue;
		const existing = chunksByFigureId.get(figureId);
		if (existing) {
			existing.push(chunk);
		} else {
			chunksByFigureId.set(figureId, [chunk]);
			orderedFigureIds.push(figureId);
		}
	}

	const eligible = orderedFigureIds.length;
	if (!options.captioner) {
		return {
			enabled: true,
			configured: false,
			eligible,
			captioned: 0,
			skipped: eligible,
			failed: 0,
			circuit_broken: false,
		};
	}
	if (eligible === 0) {
		return {
			enabled: true,
			configured: true,
			eligible: 0,
			captioned: 0,
			skipped: 0,
			failed: 0,
			circuit_broken: false,
		};
	}

	const maxFigures = boundedInteger(
		options.maxFigures,
		DEFAULT_MAX_FIGURES,
		1,
		50,
	);
	const timeoutMs = boundedInteger(
		options.timeoutMs,
		DEFAULT_TIMEOUT_MS,
		1_000,
		60_000,
	);
	const maxConcurrency = boundedInteger(
		options.maxConcurrency,
		DEFAULT_MAX_CONCURRENCY,
		1,
		4,
	);
	const maxImageBytes = boundedInteger(
		options.maxImageBytes,
		DEFAULT_MAX_IMAGE_BYTES,
		65_536,
		10 * 1024 * 1024,
	);
	const circuitBreakerThreshold = boundedInteger(
		options.circuitBreakerThreshold,
		DEFAULT_CIRCUIT_BREAKER_THRESHOLD,
		1,
		10,
	);

	const cappedIds = orderedFigureIds.slice(0, maxFigures);
	let skipped = eligible - cappedIds.length;
	let captioned = 0;
	let failed = 0;
	let consecutiveFailures = 0;
	let circuitBroken = false;
	let fatalError: unknown = null;
	let cursor = 0;

	const captioner = options.captioner;
	const beforeFigure = options.beforeFigure;

	const worker = async (): Promise<void> => {
		while (true) {
			if (fatalError !== null) return;
			const index = cursor;
			if (index >= cappedIds.length) return;
			cursor += 1;

			if (circuitBroken) {
				skipped += 1;
				continue;
			}

			if (beforeFigure) {
				try {
					await beforeFigure();
				} catch (error) {
					fatalError = error;
					return;
				}
			}
			if (fatalError !== null) return;
			if (circuitBroken) {
				skipped += 1;
				continue;
			}

			const figureId = cappedIds[index];
			const asset = assetsById.get(figureId);
			const figureChunks = chunksByFigureId.get(figureId);
			if (!asset || !figureChunks || figureChunks.length === 0) {
				skipped += 1;
				continue;
			}
			if (
				asset.bytes.byteLength === 0 ||
				asset.bytes.byteLength > maxImageBytes
			) {
				skipped += 1;
				continue;
			}

			const primaryChunk = figureChunks[0];
			const existingCaption =
				(primaryChunk.body || primaryChunk.text || "").trim() || null;
			const controller = new AbortController();
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const rawCaption = await Promise.race([
					Promise.resolve().then(() =>
						captioner.captionFigure({
							figureId,
							documentTitle: document.title || document.filename,
							sectionPath: primaryChunk.section_path,
							pageStart: asset.pageStart ?? primaryChunk.page_start,
							existingCaption,
							imageBytes: asset.bytes,
							mimeType: asset.mimeType,
							signal: controller.signal,
						}),
					),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => {
							const timeoutError = new Error(
								`Figure captioning timed out after ${timeoutMs}ms`,
							);
							controller.abort(timeoutError);
							reject(timeoutError);
						}, timeoutMs);
					}),
				]);
				const normalized =
					typeof rawCaption === "string"
						? normalizeFigureCaption(rawCaption)
						: null;
				if (normalized) {
					for (const chunk of figureChunks) {
						chunk.meta.figure_caption = normalized;
					}
					captioned += 1;
					consecutiveFailures = 0;
				} else {
					skipped += 1;
				}
			} catch {
				failed += 1;
				consecutiveFailures += 1;
				if (consecutiveFailures >= circuitBreakerThreshold) {
					circuitBroken = true;
				}
			} finally {
				if (timer) clearTimeout(timer);
			}
		}
	};

	const workerCount = Math.min(maxConcurrency, cappedIds.length);
	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	if (fatalError !== null) {
		throw fatalError;
	}

	return {
		enabled: true,
		configured: true,
		eligible,
		captioned,
		skipped,
		failed,
		circuit_broken: circuitBroken,
	};
}

function boundedInteger(
	value: number | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	return typeof value === "number" && Number.isFinite(value)
		? Math.min(max, Math.max(min, Math.trunc(value)))
		: fallback;
}
