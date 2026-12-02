# Changelog

This file records user-visible UnoRAG changes. Release evidence and environment-specific acceptance
results remain in [`docs/evidence/`](./docs/evidence/).

## [Unreleased]

## [0.5.1] - 2026-12-02

Patch release bundling the transitive `ws` security update and deployment workflow manifest retention fix (#358).

- **Transitive `ws` security patch (`GHSA-37g9-w4hg-h9qr`) (#358)**:
  - Override transitive `ws` (`.>@dbos-inc/dbos-sdk>ws`) to `8.23.1` in `package.json` (`pnpm.overrides`) and refresh `pnpm-lock.yaml`, resolving high-severity DoS advisory `GHSA-37g9-w4hg-h9qr` (`pnpm audit:prod` zero vulnerabilities).
- **Approval-gated deployment manifest retention (#358)**:
  - Increase `.github/workflows/deploy.yml` `verified-deploy-manifest-<tag>` artifact `retention-days` from `1` to `30` (matching GitHub Environment manual approval timeouts) so delayed deployment approvals no longer fail on expired manifest artifacts, backed by a regression assertion in `tests/deploy-automation.test.mjs`.
- **Upgrade note**: Upgrading from `v0.5.0` requires no database migration, configuration change, or document reindex. Upgrading directly from `v0.4.x` follows the `v0.5.0` migration `0039` and ADR-0009 collection/model notes below.

## [0.5.0] - 2026-11-29

Promotes the unreleased `0.4.13` conversation archive proxy fix (#353) together with ADR-0009 neural sparse / Ollama `bge-m3` support (#354), Qwen3.8 defaults and reranked figure companion retention (#355), opt-in library visual figure indexing, ADR-0010 network boundary cleanup, and worker Qdrant write resilience (#356).

- **Provider-native neural sparse (`sparse_v1`), Qwen3.8/Qwen3.7 defaults, and Ollama `bge-m3` private mode (#354, #355, [ADR-0009](./docs/adr/0009-provider-sparse-and-ollama-bge.md), supersedes ADR-0008)**:
  - Remove the hand-written UTF-8 FNV-1a `lexical_v1` sparse encoder (`src/core/retrieval/hybrid/sparse-vector.ts`) and offline backfill script (`scripts/qdrant-backfill-sparse.ts`).
  - Add `DashScopeNativeEmbeddingProvider` (auto-selected via `EMBEDDING_PROTOCOL=auto` for DashScope `qwen3.7-text-embedding` / `text-embedding-v3|v4`), calling `/api/v1/services/embeddings/text-embedding/text-embedding` with `output_type: "dense&sparse"` and asymmetric `text_type: "document" | "query"` to retrieve both 1024d MRL dense and learned neural sparse vectors in one request.
  - Switch Qdrant neural sparse schema to `sparse_v1` with `modifier: "none"` (preventing double IDF weighting on neural sparse outputs and failing closed on legacy `lexical_v1` or `modifier: "idf"` collections).
  - Adapt `OpenAICompatibleEmbeddingProvider`, `QdrantCollectionManager`, health probes, and retrieval runtime for **Ollama + `bge-m3`** private deployments: automatically omit `dimensions` for Ollama / fixed-dimension local models (`EMBEDDING_SEND_DIMENSIONS=auto`) while strictly validating returned vector length against `EMBEDDING_DIM`, create/accept dense-only Qdrant collections (`expectSparse: false`), and run pure dense retrieval cleanly without fallback errors.
  - Update default cloud models to `CHAT_MODEL=qwen3.8-flash`, `EMBEDDING_MODEL=qwen3.7-text-embedding`, and `RERANK_MODEL=qwen3.7-text-rerank`, injecting `enable_thinking: false` by default only on DashScope chat/judge/VLM requests and connection probes (`AI_ENABLE_THINKING` / `JUDGE_ENABLE_THINKING` overrideable; never sent to non-DashScope endpoints).
  - Preserve authorized lineage-linked `figure` companions of passing anchor chunks after cross-encoder reranking when pre-rerank `dense_score >= threshold` and rerank score meets the `0.5 * threshold` companion floor, across both `DefaultRetrievalService` (including trace inspection) and `NativeAskRuntime.adjudicate()`, while keeping the standalone text evidence threshold (`0.4` balanced) unchanged for refusal safety.
- **Opt-in library visual figure indexing (`figure_caption_enabled`) (#356)**:
  - Add migration `0039_figure_caption_enabled.sql` adding `figure_caption_enabled` (`boolean DEFAULT false NOT NULL`) to `app.libraries` and a snapshotted `figure_caption_enabled` (`boolean`) column on `app.document_versions` (participating in `requires_reindex` staleness detection, audit logs, and immutable `document.ingest` job payloads).
  - Add bounded, fail-open ingest-time VLM figure captioning (`src/core/ingest/figure-caption.ts`, versioned prompt `unorag.ingest.figure_caption@1.0.0`) on `dbos-worker` driven purely by deployment `VLM_*` environment variables (keeping `unorag_worker_login` strictly isolated from `app.organization_model_settings`), with concurrency pool, per-figure timeout, 20-figure cap, 3-consecutive-failure circuit breaker, cooperative job cancellation checks, and metadata-only `parser_report.metrics.figure_captioning` counters.
  - Isolate generated captions (`<= 600` chars) strictly to `embed_text` (`dense` + `sparse_v1`) and the retrieval-only `figure_caption` Qdrant payload field (used in cross-encoder reranking and lexical scoring, excluded from overlap deduplication and never copied into `InternalCitation.body`, `text`, or `snippet`).
  - Add a **Visual figure indexing / 图表视觉索引** Base UI switch to the library create/edit dialog, header chip badge when enabled, `/api/rag/health` `ingest_figure_caption_available` probe, and Compose/Helm worker VLM environment bindings.
- **Deployment-owned network boundaries and ADR cleanup (#356, [ADR-0010](./docs/adr/0010-deployment-owned-network-boundaries.md))**:
  - Retire `EXTERNAL_PARSER_ALLOWED`, `ParserDeploymentPolicy`, `parse_preference="local_only"`, and Ask `local_only_policy` VLM gating; operators control data residency through configured provider endpoints, VPC/firewall egress rules, and credentials rather than duplicate in-app switches, while preserving credential isolation (`unorag_worker_login`), SSRF/host allow-lists, and no-credential result downloads.
  - Keep read-side compatibility by projecting legacy `parse_preference="local_only"` rows and jobs to `"auto"`, while rejecting new API writes of `"local_only"` with HTTP `400` and retiring `EXTERNAL_PARSER_ALLOWED` automatically during Compose `init-config.sh` upgrades.
  - Archive superseded ADR-0008 out of `docs/adr/` into the `docs/adr/README.md` history table (commit `d21c91c`) and calibrate status notes across ADR-0002, ADR-0003, and ADR-0005.
- **Worker Qdrant bulk-write timeout and transient abort classification (#356)**:
  - Give `dbos-worker` Qdrant writes a 30s default floor (`QDRANT_WRITE_TIMEOUT_MS`, falling back to `max(QDRANT_TIMEOUT_MS, 30000)`) while keeping Web query/health probes at `QDRANT_TIMEOUT_MS` (5s), and classify HTTP client `AbortError` / `TimeoutError` aborts in `classifyWorkerError` as retryable `dependency_timeout` rather than permanent `job_cancelled`.
- **Conversation Archive unlinked and historical-library proxy filtering (#353)**:
  - Skip active-library `findAuthorizedLibrary` precheck exclusively on `GET`/`HEAD /api/rag/v1/threads` in `src/lib/server/rag-proxy.ts` (via `requiresAuthorizedLibraryPrecheck` in `src/lib/server/rag-permissions.mjs`), allowing `library_id=__unlinked__`, `library_id=all`, and archived threads belonging to deleted libraries to reach `handleNativeConversationRequest` while keeping `POST /v1/threads`, `/v1/retrieve`, `/v1/ask`, and document download routes fail-closed (`404`).
- **Upgrade note**: Apply migration `0039` (`drizzle/0039_figure_caption_enabled.sql`). Remove `EXTERNAL_PARSER_ALLOWED` from custom environment files (`init-config.sh` cleans it automatically for Compose); legacy `parse_preference="local_only"` rows normalize transparently to `"auto"` without a data migration. Migrating an existing ADR-0008 (`lexical_v1`) deployment to `qwen3.7-text-embedding` (`sparse_v1`) or Ollama `bge-m3` requires pointing `QDRANT_COLLECTION` to a fresh collection (or clearing test collections) and reindexing active documents.

## [0.4.13] - Not Released

PR #353 bumped `package.json` to `0.4.13`, but no `v0.4.13` tag, images, or GitHub Release were published; all changes from `#353` are promoted in `v0.5.0`.

## [0.4.12] - 2026-11-27

Promotes all `v0.4.11` hardening, streaming COS restore, and server-side pagination/search changes below alongside base-image Debian Bookworm security updates across all four release images.

- **Release base-image OS security updates (`CVE-2025-6020`)**:
  - Run `DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends` after bootstrapping patched APT in the `runtime-deps` (`ops`/`worker`), `migrator`, and `runner` (`web`) stages of `deploy/docker/web.Dockerfile`, upgrading `linux-pam` (`libpam0g`, `libpam-modules`, `libpam-modules-bin`, `libpam-runtime`) from `1.5.2-6+deb12u2` to `1.5.2-6+deb12u3` and applying current Debian Bookworm security updates.
- **Retrieve post-revocation authorization, parser error sanitization & bounded memory (#348, #350)**:
  - Bind deterministic `aclRevision` (SHA-256 over active `generationId:aclFingerprint` pairs) in `DrizzleActiveGenerationResolver` -> `AuthorizedScope` -> `buildScopedRetrievalCacheKey`, invalidating cached Retrieve entries immediately after in-place ACL projection on an unchanged generation.
  - Enforce final delivery identity, library, and batched active-version citation re-authorization (`DrizzleHistoricalCitationAuthorizer(..., versionPolicy: "active")`) in `executeNativeRetrieval` across both workspace session retrieval (`handleNativeRetrievalRequest`) and Knowledge API v1 service-key retrieval (`forwardIntegrationRag`).
  - Strip upstream HTTP response bodies from `ParserProviderHttpError.message` (retaining only HTTP status, method, code, and regex-allowlisted request IDs), map external parser failure `error_code` values strictly to a closed internal enum across `MinerUProvider`, `MinerU302Provider`, and `DocumentParser`, and fix the double-escaped regex in `src/worker/errors.ts` with slug validation for persisted error codes.
  - Bound in-memory retention in `LiteParseProvider` and synchronous `MinerUProvider` (`file-parse`) with post-`fetchResult` immediate payload release plus TTL, entry-count, and byte budgets while protecting a single large completed result awaiting its first delivery from self-eviction and keeping DBOS retry compatibility.
- **Streaming COS archive restore (#348)**:
  - Refactor `restoreCosObjects()` in `scripts/cos-object-backup.mjs` so Phase 1 stream-verifies every archive file's SHA-256 without buffering the archive in RAM, and Phase 2 streams objects via `createReadStream` with bounded concurrency.
- **Server-side pagination & search for Conversation Archive and Document Ledger (#349, #350)**:
  - Extend `ConversationRepository.listThreads` / `countThreads` and `GET /api/rag/v1/threads` with wildcard-escaped server-side title search (`q`), library/unlinked (`__unlinked__`) filtering, PostgreSQL microsecond-preserving `(updated_at, created_at, id)` keyset cursor pagination, and `limit + 1` lookahead up to 201 rows; update `ArchivePanel` with debounced server search and **Load older conversations** beyond the initial 40 threads.
  - Extend `GET /api/libraries/[libraryId]/documents` with `paginated=1`, NFKC trigram-indexed `q` search, `task=all|processing|failed`, `status`, `include_report=0|1`, and single-pass ACL-scoped summary counts, omitting JSONB `parser_report` / `jobs.payload` from lightweight list projections; add ACL-enforced `GET /api/libraries/[libraryId]/documents/[documentId]` loaded on demand by `DocumentDetailSheet`, and switch Ask sample questions (`limit=12`) and `IngestJobsProvider` polling (`limit=50`) to lightweight queries.
- **Upgrade note**: Upgrading from `v0.4.10` requires no database migration, configuration change, or document reindex.

## [0.4.11] - Not Released

The `v0.4.11` tag failed the pre-push Trivy image scan (`CVE-2025-6020` in Debian Bookworm `linux-pam` `1.5.2-6+deb12u2`, fixed in `1.5.2-6+deb12u3`). No images were pushed to GHCR/ACR and no GitHub Release was published; the tag remains immutable and its application changes are promoted in `v0.4.12`.

## [0.4.10] - 2026-11-26

- **Verified Tencent COS object-byte backup & disaster recovery (#346)**:
  - Add `scripts/cos-object-backup.mjs` bundled into the `ops` and `builder` stages in `deploy/docker/web.Dockerfile` and exposed via the `cos-object-backup` service under `profiles: ["ops"]` in `deploy/compose/docker-compose.yml`.
  - Add `--include-cos-objects` (and `UNORAG_BACKUP_COS_OBJECTS=true`) to `deploy/compose/scripts/backup.sh` to download all PostgreSQL-referenced COS objects (`app.document_versions` + `app.document_figure_assets`) with path-traversal validation and SHA-256 verification into `documents.cos.tgz` (`COS_OBJECTS.json` + `COS_OBJECTS.sha256`), recorded in `MANIFEST.txt` and `CHECKSUMS.sha256`, while keeping default pre-upgrade maintenance backups fast.
  - Upgrade `deploy/compose/scripts/restore.sh` to automatically verify and restore `documents.cos.tgz` bytes back to COS (`ACL: "private"`, post-upload `headObject` size verification, fail-closed on missing or tampered bytes before uploading anything), backed by `tests/cos-object-backup.test.mjs` and `tests/deploy-automation.test.mjs` and documented in `docs/OPERATIONS.md`.
- **Complete removal of `diskcache` from offline evaluation tooling (#346, closes #202)**:
  - Exclude transitive `diskcache` via `[tool.uv].exclude-dependencies = ["diskcache"]` in `scripts/evaluation/pyproject.toml` and regenerate `scripts/evaluation/uv.lock`, removing `diskcache v5.6.3` (CVE-2025-69872) completely while installing a fail-closed stub module in `scripts/evaluation/ragas_offline.py` before importing `ragas` (`ci/offline-evaluation` 16/16 PASS).
- **Upgrade note**: Upgrading from `v0.4.9` requires no database migration, configuration change, or document reindex. Existing COS deployments can enable offline object-byte disaster recovery archives immediately with `./scripts/backup.sh --include-cos-objects`.

## [0.4.9] - 2026-11-26

- **Default selective conflict verification & Ask prompt calibration (#344)**:
  - Switch `ASK_CONFLICT_CHECK_MODE` default from `always` to `selective` across runtime (`src/server/http/ask/native-runtime.ts`), Compose (`deploy/compose/docker-compose.yml`), advanced config template (`deploy/config/runtime.advanced.env.example`), and `docs/ARCHITECTURE.md`, expanding EN/ZH single-document thematic allowlist cues while strictly preserving full conflict verification for all rules, dates, thresholds, numbers, permissions, comparisons, and multi-document candidates (`ASK_CONFLICT_CHECK_MODE=always` remains available as an explicit opt-in).
  - Register `chat@1.18.0`, `judge@1.18.0`, `conflict@2.5.0`, and `conflict_review@1.1.0` to support explicit hypothetical "what-if" target inputs, static PB (`收盘价 / BPS`), cross-unit decimal normalization prior to summation, section-covered summary tolerance without requiring a standalone overview paragraph, and calibrated conflict boundaries for blank signature date placeholders and general-law vs specialized-clause scopes.
- **Approval-gated deployment SSH resiliency & offline Ragas hardening (#344, #202)**:
  - Increase ephemeral SSH `ConnectTimeout` to `30s`, add `ConnectionAttempts 3`, and add bounded 3-attempt retries only around the idempotent `mktemp` handshake and manifest `scp` upload in `.github/workflows/deploy.yml` (never retrying the remote upgrade command itself).
  - Upgrade offline evaluation tooling (`scripts/evaluation/pyproject.toml` + `uv.lock`) from `ragas==0.4.3` to `ragas==0.4.4` (resolving CVE-2026-6587 / Dependabot `#69` & `#72`) and fail-close `diskcache` (`Cache`, `FanoutCache`, `Deque`, `Index`) at runtime in `scripts/evaluation/ragas_offline.py` before importing `ragas` to neutralize CVE-2025-69872 (`#70`, still unpatched upstream in offline-only tooling outside all four product images).
- **Upgrade note**: Upgrading from `v0.4.8` requires no database migration or document reindex. `ASK_CONFLICT_CHECK_MODE` now defaults to `selective`; set `ASK_CONFLICT_CHECK_MODE=always` if your deployment requires unconditional single-document thematic conflict verification.

## [0.4.8] - 2026-11-26

- **Thin pre-retrieval router & bilingual intent handling (#342)**:
  - Introduce cross-corpus `thinPreRetrievalRoute` (`src/core/ask-graph/nodes/thin-router.ts`) for fast EN/ZH `compare`, `summary`, explicit table, and follow-up classification, English `Compare A and B on ...` sub-query fan-out, and short domain identifier bypass (`SLA`, `ROI?`, `GDPR`, `K8s`, etc.) without misclassifying full English sentences.
  - Tighten `SELF_CONTAINED_RETRIEVAL_PATTERN` in `routing.ts` and wire an opt-in, fail-open `DecisionRouterPort` (`ASK_GRAY_ZONE_ROUTER_ENABLED=true`, off by default, 1.5s timeout, `>= 0.6` confidence gate) for gray-zone short terms.
- **Evidence-driven table dispatch & extreme-row entity context (#342)**:
  - Upgrade implicit EN/ZH aggregation/extremum/filter/count/ordinal questions (`evidence_driven_table_operation`) to deterministic table execution only after unified recall hits real `table_id` evidence, scoped strictly by `(doc_id, document_version_id, table_id)`, verified via local `<1ms` dry-run (`executePlannedTableQuery`), and rolled back losslessly to prose on mismatch.
  - Append `describeRow(...)` for tied extreme rows in single `min`/`max` table answers so entity names are preserved alongside numeric extrema.
- **Gap-driven targeted Judge retry & runtime resilience hardening (#342)**:
  - Register `judge@1.17.0` with optional short `missing_query` and fix the first-attempt threshold (`attempts<=1`); `retryNode` executes targeted follow-up retrieval (`retry_strategy: "judge_missing_query"`) or clean bilingual `compact_fallback`, merging attempt-2 hits with retained authorized first-round citations and `evidenceDocuments` while guarding against same-`doc_id` cross-generation mixing.
  - Enforce `metadata-only` privacy by stripping raw `missing_query` from `safeJudgement`, conversation debug, public retrieval debug, and `ask_run_stages` (persisting only sanitized enum codes `route_reason`, `route_layer`, `evidence_dispatch`, `retry_strategy`).
  - Harden `StructuredOutputAdapter.judgeWithMetadata` to retry contradictory `{ action: "generate", sufficient: false }` outputs and normalize unreachable final-attempt `retry` responses to `refuse`; add single automatic retry on stale keep-alive socket drops (`UND_ERR_SOCKET`, `ECONNRESET`, `EPIPE`) for idempotent Qdrant `query`/`scroll` reads; and preserve verbatim history subjects across CJK/ASCII spacing differences during multi-turn follow-up rewriting.
- **Upgrade note**: Upgrading from `v0.4.7` requires no database migration, configuration change, or document reindex. `ASK_GRAY_ZONE_ROUTER_ENABLED` defaults to `false`.

## [0.4.7] - 2026-11-26

- **Unified `auto` reranking, `sparse-only` escalation & `/rerank` provider compatibility (#340)**:
  - Unify runtime `auto` rerank escalation across bilingual EN/ZH exact lookups, rewritten follow-ups, comparison, multi-aspect facts, derived calculations, and retry attempts, while keeping deterministic `tableOnly` probes fast without unintended auto-reranking.
  - Automatically upgrade hybrid retrieval to cross-encoder reranking when `sparse-only` (`dense_score=null`) candidates appear (including single sparse-only hits), preserving ADR-0008 `lexical_v1` immutability.
  - Support singular `/rerank` endpoints (vLLM, SiliconFlow, Xinference, Jina, Cohere, Voyage), Voyage `{ data }` responses with `top_k` payloads, raw-logit sorting prior to score clamping, and an optional `embedDocumentChunks` port for contextualized embedders.
- **Owner-only Models & Providers settings, live connection probing & deployment lock mode (#340)**:
  - Add migration `0038_organization_model_settings.sql` and least-privilege role grants (`unorag_web`: `SELECT, INSERT, UPDATE`; `unorag_worker`: `REVOKE ALL`), verified in `verify-runtime-roles.sql`.
  - Add Owner-only `/app/settings#models` UI and `/api/organization/model-settings` + `/api/organization/model-settings/test` endpoints for online hot-switching of Chat, Judge, Rerank, and VLM with AES-256-GCM envelope encryption (HKDF + org/slot AAD, write-only, zero-downtime rotation via `MODEL_SETTINGS_ENCRYPTION_KEY_PREVIOUS`), live connectivity / `json_schema` / `/rerank` / 1×1 PNG vision probing, SSRF/DNS/redirect hardening, key-to-URL binding, rate limits, and audit logging (`organization.model_settings.updated`).
  - Keep Embedding deployment-locked and read-only in UI, and add `MODEL_SETTINGS_LOCKED=true` deployment lock mode across Compose, Helm, and `.env.example`.
- **Simplified 3-field Workspace Ask policy & env cleanup (#340)**:
  - Collapse 6 legacy workspace Ask settings keys into 3 canonical keys (`answer_profile`, `reranking: auto | on | off`, `session_memory_enabled`), keeping Qdrant hybrid retrieval always enabled at workspace level (deployment kill-switch `TS_RETRIEVAL_HYBRID_ENABLED=false`, documented in ADR-0008).
  - Project pre-upgrade DB rows seamlessly on read while rejecting retired keys on write; remove redundant `TS_RETRIEVAL_RERANK_ENABLED` across runtime, Compose, Helm, `.env.example`, and `init-config.sh` retirement rules (leaving `TS_RETRIEVAL_RERANK_ALLOWED` as the single deployment rerank kill-switch).
- **Upgrade note**: Apply migration `0038` (`drizzle/0038_organization_model_settings.sql`) via the standard upgrade flow; run `init-config.sh` to retire `TS_RETRIEVAL_RERANK_ENABLED` if present. Legacy workspace Ask settings project automatically on read; no document reindex is required.

## [0.4.6] - 2026-11-25

- **Pinned pnpm 10.34.9 toolchain & build-script hardening (#338)**:
  - Upgrade pinned `pnpm` from `9.7.1` to `10.34.9` across `package.json`, `deploy/docker/migrator/package.json`, all 4 Corepack stages in `deploy/docker/web.Dockerfile`, and `docs/DEVELOPMENT.md`.
  - Set explicit pnpm 10 build-script hardening with `onlyBuiltDependencies: ["esbuild"]` and `ignoredBuiltDependencies: ["protobufjs"]`; `pnpm-lock.yaml` remains unchanged (0 diff).
- **Automatic local toolchain switching & CI version alignment (#338)**:
  - Add root `mise.toml` with `node = "22"` and `pnpm = "10.34.9"` for automatic local toolchain switching.
  - Remove the duplicate hardcoded `version` from `.github/workflows/ci.yml` so `pnpm/action-setup@v6` reads `packageManager` as the single source of truth.
- **Upgrade note**: Upgrading from `v0.4.3`, `v0.4.4`, or `v0.4.5` requires no database migration, configuration change, or reindex.

## [0.4.5] - 2026-11-25

- **Full overlay scrollbars & zero scroll-lock layout jitter (#336)**:
  - Add root `WindowScrollbar` (`src/components/ui/window-scrollbar.tsx`, mounted in `src/app/layout.tsx`) and hide native inset `html` scrollbars while removing global `*::-webkit-scrollbar` overrides so `window.innerWidth === documentElement.clientWidth` holds across desktop browsers, keeping Base UI `useScrollLock` on its zero-shift overlay path when opening sheets, dialogs, popovers, and menus.
  - Upgrade `src/components/ui/scroll-area.tsx` with `ScrollAreaPrimitive.Content` resize tracking, `no-scrollbar` anti-flash viewport styling, hover/scroll auto-fading overlay `ScrollBar` indicators, and `vertical` / `horizontal` / `both` orientations.
  - Compose `MessageScroller` (`src/components/ui/message-scroller.tsx`) with `@base-ui/react/scroll-area` and migrate workbench scroll surfaces (`#workspace-content`, Settings, Operations dashboard/error drawer, Ask trace drawer, Document detail sheet, Audit panel, Theme selector, and dual-axis `LedgerTable` with sticky headers) to overlay `ScrollArea`, backed by Playwright zero-jitter regression coverage.
- **Upgrade note**: Upgrading from `v0.4.3` or `v0.4.4` requires no database migration, configuration change, or reindex.

## [0.4.4] - 2026-11-25

- **Direct post-auth navigation & entering-workspace loading state (#334)**:
  - Navigate directly to `/app/ask` across `/login`, `/account-access`, `/change-password`, and `/invite` instead of hopping through `/app` (keeping `/app` as a bookmark fallback).
  - Replace `router.replace(...)` + `router.refresh()` on auth boundaries (sign-in, email OTP/link consume, password setup, invite acceptance, and sign-out) with hard document navigation (`window.location.replace(...)`) to avoid duplicate RSC refresh races and stale client router cache entries.
  - Keep form controls disabled and display entering-workspace loading feedback (`正在进入工作区...`, `正在进入工作区，请稍候…`, `正在前往修改密码...`) with `motion-reduce:hidden` spinners until navigation commits.
- **Deployment automation `inspect-lifecycle` fix (#333)**:
  - Fix `deploy/compose/scripts/remote-deploy.sh` so post-upgrade lifecycle inspection invokes `node scripts/inspect-lifecycle.mjs` with `--fail-on-dead --fail-on-stuck --fail-on-acl-projection` instead of overriding the container command with bare flags.
- **Upgrade note**: Upgrading from `v0.4.3` requires no database migration, configuration change, or reindex.

## [0.4.3] - 2026-11-25

- **Approval-gated deployment workflow & safe image/backup retention (#330)**:
  - Add `.github/workflows/deploy.yml` with pre-approval `SHA256SUMS` + Cosign v3 digest verification, GitHub Environment manual approval gate, `remote-deploy.sh` execution, and live `/api/rag/health` version/digest verification.
  - Add `--retain N` verified backup rotation in `backup.sh` and safe old-image pruning (`prune-release-images.sh` / `upgrade.sh --prune-old-images`) retaining active and rollback pins.
- **Cross-device 6-digit email OTP & auth form polish (#331)**:
  - Add migration `0037_account_email_otp.sql` supporting 6-digit one-time verification codes alongside single-use magic links for email sign-in and password reset, backed by per-row salted SHA-256 hashes, mutual-exclusion single-use consumption, 5-attempt lockout, and account-scoped Redis rate limits.
  - Adopt official shadcn `base-nova` `InputOTP` and fix the 64px vertical spacing break on `/login` and `/account-access`.
- **Upgrade note**: Apply migration `0037` (`drizzle/0037_account_email_otp.sql`) via the standard upgrade flow; no reindex or configuration change is required.

## [0.4.2] - 2026-11-25

- **Public homepage bilingual & dual-theme motion upgrade**:
  - Upgrade all 12 offline Remotion product workflow reels and posters (`hero`, `library`, `trace` × `en`/`zh-CN` × `light`/`dark` in `tools/landing-video/` → `public/landing-media/`) with local self-hosted variable `Geist` / `Geist Mono`, pure-vector dual-tone `UnoMark`, scanline citation verification, honest hybrid retrieval + rerank candidate ranking, pre-retrieval ACL isolation (`0 leaks` with localized tactile click ring), 3D `row-embed` dual-state document governance, and sequential stage timing waterfall + token ledger.
  - Refresh homepage micro-interactions in `src/components/landing/` (`layoutId` sliding chapter & evidence tabs, 2px hairline playback rail with `preload="auto"` on priority Hero reel, staggered trace steps, continuous scroll `TaglineReveal`, and subtle card/FAQ transitions), preserving `prefers-reduced-motion`, WCAG AA contrast across all 4 built-in themes, and 0 `/api/` calls on public load.
  - Update SHA-256 digests in `assets/provenance.json` for all 12 regenerated posters.
- **Local model deployment & onboarding documentation (#327, #328)**:
  - Map `host.docker.internal` in `deploy/compose/docker-compose.yml` so Docker containers reach host-local Ollama / vLLM runtimes seamlessly, and expand local model & first-time onboarding docs in `README.md`, `README.zh-CN.md`, `docs/DEPLOYMENT.md`, and `docs/OPERATIONS.md`.
  - Add inline model-switching hints to `deploy/config/runtime.env.example` / `runtime.secret.example` and Helm split-key guidance in `deploy/helm/README.md`.
- **Upgrade note**: Upgrading from `v0.4.1` requires no database migration, configuration change, or mandatory reindex.

## [0.4.1] - 2026-11-24

- **Deployment rerank kill-switch & Ask policy optimistic locking (#320)**:
  - Add `TS_RETRIEVAL_RERANK_ALLOWED` deployment-level kill-switch so operators can disable reranking globally even when workspace settings request it.
  - Enforce same-origin checks, `policy_version` optimistic locking (`409` on stale concurrent writes), and transactional audit logging on `PATCH /api/workspace/settings`, with aligned bilingual Workspace Settings UI.
- **Grounded table lookup hardening & live retrieval accuracy fixes (#322, #323, #324)**:
  - Guard duplicate/omitted table headers in `deriveGroundedTableLookup()` and `selectRowValues()`, eliminating uncaught `TypeError` (HTTP `503`) failures on financial tables with repeated column headers.
  - Enable parent `section` expansion for table-projection chunks (`record_type === "chunk" && !figure_id`) so surrounding footnotes, units, and split-table continuations stay attached while keeping prose sibling lookup untouched; broaden `baseTopK` to `>= 10` for derived calculation queries (e.g., static P/E, CAGR, ratios).
  - Add bounded adjacent micro-section coalescing (`src/core/retrieval/section-window.ts`) for short numbered chapters and sequential Arabic/Chinese sub-items within the existing tenant/workspace/library/document/generation/ACL boundary, and infer nested heading depths in `mineru-provider.ts` when MinerU outputs flattened `text_level: 1` headings.
- **UI zoom layout, evaluation cost controls & dependency maintenance (#311, #321, #325)**:
  - Fix 200%-zoom wrapping in `workspace-ask-settings-panel.tsx` and align the full 324-test Playwright E2E suite.
  - Raise default ingestion timeout in `scripts/evaluation/run-hf-benchmark.ts` to 60 minutes with fail-fast on incomplete corpora unless `--allow-incomplete-corpus` is set, and add `--reuse-or-create [name]`, `--only-ids <csv>`, and `--only-failed-from <report.json>` for zero-reingest and targeted regression reruns.
  - Apply Dependabot maintenance bump for `tools/landing-video` (#311).
- **Upgrade note**: Upgrading from `v0.4.0` requires no database migration, configuration change, or mandatory reindex. Adjacent micro-section coalescing improves existing indexed corpora immediately; reindexing PDFs additionally persists inferred MinerU heading depths.

## [0.4.0] - 2026-11-24

- **Token-aware chunking (`v2`) & balanced comparison context (#308)**:
  - Introduce a deterministic pure-TypeScript token estimator (`src/core/text/token-estimate.ts`) for CJK/Latin/symbol-mixed text and advance default chunking to `CHUNK_POLICY_VERSION = "v2"` (400 tokens target / 60 overlap / 1,800-char cap), while keeping explicit character `chunkSize` overrides backward compatible.
  - Auto-select `table_heavy` when Markdown tables exceed 40% of a document's text volume (zero extra LLM cost).
  - Budget parent context expansion by estimated tokens (`1,200` tokens / `4,500`-char hard cap) and allocate comparison context (`8,000` tokens) evenly across subjects via round-robin while preserving contiguous verbatim conflict excerpts.
- **Default-on Hybrid retrieval, short-term memory compaction & embedding preflight (#307, #300)**:
  - Require Qdrant server-side named Dense + `lexical_v1 (modifier: "idf")` Sparse/RRF and remove the 10,000-chunk application-layer BM25 fallback.
  - Enable Hybrid retrieval by default for workspaces while preserving independent workspace (`on`/`off`/`auto`) and deployment-level (`TS_RETRIEVAL_HYBRID_ENABLED=false`) kill-switches, and keep `auto`-mode first-pass reranking for retrieval-sensitive questions.
  - Compact long assistant replies into bounded structured context projections when building model prompt history, leaving archived full text and `MemoryProvenance` untouched.
  - Detect Qdrant/Embedding dimension mismatches at startup, `/api/rag/health`, and ingestion preflight with actionable, credential-safe operator guidance.
- **Ephemeral Retrieval Trace Inspector (#306)**:
  - Add Admin/Editor-only (`writeLibraries`, excluding `service_key`) ephemeral `include_trace_details: true` inspection on `/api/rag/ask` (JSON and SSE) showing coarse Top-K vs reranked/selected diff, dropped candidates with fresh ACL reauthorization, `cache-control: no-store`, and `ScopedRetrievalCache` bypass.
  - Keep persisted request logs 100% `metadata-only` (no raw chunks or snippets stored) and surface a 4-section trace drawer in Ask UI.
- **Streamlined deployment configuration & hot workspace policies (#305, #304)**:
  - Add canonical environment aliases (`LLM_API_KEY`, `LLM_BASE_URL`, `UNORAG_BASE_URL`) and slim `deploy/config/runtime.advanced.env.example` (108 → 74 keys) while preserving legacy overrides during `init-config.sh`.
  - Add workspace-level alert thresholds (`alert_thresholds` JSONB with optimistic `alert_policy_version` locking) and independent Hybrid/Rerank controls editable live in Workspace Settings.
  - Consolidate documentation, slim `docs/DESIGN.md`, calibrate ADR-0002/0003/0005/0007/0008, and remove legacy residue.
- **Pre-release security, RAG, UI & deployment hardening (#313–#318)**:
  - **Security, ACL & DBOS lifecycle (#313, #316)**: Prevent `removeWorkspaceMember` from turning sole-grantee restricted documents workspace-wide public (preserving locked-down ACL, triggering `document.acl.project`, revoking active sessions, and writing audit logs); enforce same-origin checks on Cookie write endpoints, `POST /api/auth/password` length/rate limits, fail-closed Service Key scope/`library_ids` validation, and cross-provider credential origin binding; fix custom `library_id` figure asset FK errors, pre-dispatch cancelled jobs starving DBOS reconciliation, and `cancel` overwriting `deleting` tombstones.
  - **RAG core, tables, parsing & prompt fidelity (#313, #317, #318)**: Fix `grounded_table_lookup` Judge retry loop, score sparse-only exact hits when Rerank is off, deduplicate after full reranking rather than truncating `topN` prematurely, fix unit-scaled table aggregation (`万元`/`%` headers and JSON numeric predicates), bound oversized `table`/`code` chunks, detect numeric/year sub-headers in merged XLSX tables, populate MinerU `section_path` and scoped `record_id` parent/sibling expansion, guard `ScopedRetrievalCache` (`expandParentContext` and non-caching degraded results) and MinerU redirect/ZIP bounds, and restore parallel-metric qualifier preservation in `chat@1.17.0`.
  - **UI contrast, Ask state isolation & bilingual coverage (#313, #315)**: Bring all 4 built-in themes (light/dark) and hover/highlight states to WCAG AA (`>= 4.5:1`), isolate Ask cross-thread/library state and archived trace authorization, surface `health.recovery` guidance and localize remaining English-mode labels/toasts/errors, distinguish post-retrieval trace outcomes, and align the full 5-spec Playwright suite.
  - **Compose, Helm, alerting & release pipeline (#314)**: Wire missing COS environment variables to Helm `dbos-worker` and per-privilege runtime role grants/verification to Helm migrations, align Compose `web` and `dbos-control` Qdrant settings, support `critical -> warning` alert de-escalation with peak-severity recovery emails and per-workspace control-cycle isolation, fix `init-config.sh` typo, and gate GHCR/ACR image publishing behind Trivy vulnerability scans.
- **Product UI, bilingual i18n & evaluation tooling (#299, #301, #309)**:
  - Add browser-aware EN/ZH interface language switching, redesigned landing and auth shells, 4 built-in themes (`vercel`, `claude`, `violet-bloom`, `modern-minimal`) with circular View Transitions toggle, and server-side audit filtering/CSV export.
  - Add bounded `--concurrency <1..8>` execution to `scripts/evaluation/run-hf-benchmark.ts`.
- **Upgrade note**: Apply migration `0036` (`drizzle/0036_workspace_alert_thresholds.sql`) using the documented drain/backup procedure. Fresh and upgraded deployments require a Qdrant collection with named Dense + `lexical_v1 (modifier: "idf")` sparse vectors; on pre-v0.4 collections without `lexical_v1`, recreate the collection or switch `QDRANT_COLLECTION_NAME` before serving traffic.

## [0.3.6] - 2026-11-21

- Recognize supported Chinese query verbs attached directly to filenames. Exact
  filenames still take precedence, quoted names remain literal, and ambiguous or
  inaccessible sources are not used as evidence.
- No database migration, configuration change, or reindex is required.

## [0.3.5] - 2026-11-20

[Release acceptance](./docs/evidence/2026-11-20-v0.3.5-release.md) covers the exact
signed build, the test-only browser rerun, and the Hong Kong rollout.

- Accept multi-sheet Excel workbooks with bounded decompression and structured
  table extraction. Add optional MinerU figure crops and opt-in model-assisted
  chart reading; figure access follows the active document version and ACL.
- Expand retrieved context within the same authorized generation, bound
  comparison context, and support deterministic arithmetic. Selective conflict
  bypass remains opt-in; normal fact verification stays enabled by default.
- Add a guarded sparse-vector backfill for a new collection without re-embedding.
  It is an operator tool, not an automatic upgrade step.
- Let qualified first-turn document descriptions reach authorized retrieval and
  evidence judgment. Bare references and references remaining elsewhere in the
  question still require clarification; a description does not prove identity.
- Ground follow-up retrieval, table planning and evidence judgment in entities from
  recent, continuously authorized conversation history. Keep the original question
  in archives; history never substitutes for current authorized evidence.
- Preserve bounded clarification choices across temporary sessions and archives.
  Unknown choices do not renew the five-minute deadline; expired, revoked, replaced
  or deleted sources cannot be revived by old conversation text. Private memory
  provenance stays out of public conversation/debug responses.
- Track accepted asynchronous document deletion until its actual terminal state.
  Prevent stale list responses and cross-library navigation from hiding jobs or
  updating the wrong cache; failed deletion remains visible and retryable.
- Preserve a deleted-library tombstone for empty libraries, matching asynchronous
  deletion and avoiding foreign-key failures when archived conversations remain.
- Add a versioned multi-turn acceptance matrix using real product APIs and isolated
  synthetic libraries. The runtime release gate includes clarification expiry;
  development runs and skipped scenarios cannot grant release approval.
- Stop old topics from competing with a newer explicit question, preserve failed
  or cancelled request boundaries and expired clarification markers, and restore
  deterministic table execution after a short clarification choice.
- Add Ask feedback reasons, operational triage and an export skeleton for manually
  reviewed golden cases. Add scope-bound, process-local short-TTL retrieval caching
  and an optional Redis-backed cross-Web LLM concurrency gate, with explicit
  fail-closed configuration rather than a Provider RPM/TPM quota guarantee.
- Parse Markdown pipe tables into TableIR, retrieve authorized document catalog
  candidates with pg_trgm, and retain numeric qualifiers and deterministic table
  inline citations. Qdrant Sparse/RRF and conditional Contextual Retrieval remain
  experimental and disabled by default.
- Upgrade note: apply migrations `0033` (feedback), `0034` (pg_trgm catalog
  indexes), and `0035` (figure assets) with the documented drain/backup procedure.

## [0.3.4] - Not Released

The signed candidate passed three-round quality, multi-turn evaluation, isolation,
provider fault, and isolated restore gates. The complete browser suite was
298/300: the same external-delete-retry case timed out on both viewports. The
original run is retained as failed; a later focused pass does not change it.

## [0.3.3] - Not Released

The immutable signed build passed fresh installation, isolation, infrastructure
recovery and application upgrade/rollback, but its own three-round quality gate
failed at 120/126. Two qualified first-turn document lookups were incorrectly
treated as dangling conversation references before retrieval in every round.
The tag and original failures remain immutable; no GitHub Release was published
and the Hong Kong reference instance remained on v0.3.2.

## [0.3.2] - 2026-11-15

Signed images passed their own HK acceptance: three-round quality 126/126,
27-file business matrix (88 positive, 15 refusal, 8 lifecycle workflows),
282 browser cases and fresh agent semantic review. This promotes the unreleased
UI, theme and token-accounting changes below; earlier failed tags stay immutable.
See [release evidence](https://github.com/codexlin/UnoRAG/blob/b70b9546a6ac67a4be6dc1d35bd79421d9ad1988/docs/evidence/2026-11-15-v0.3.2-release.md) for exact
digests, boundaries and the known P2 numeric-qualifier/inline-attribution gaps.

- Keep already-selected figure/table companions directly linked to cited passages
  in the same document version and generation. Final source projection runs once;
  JSON, SSE, archives and the ledger share the exact result. Unrelated documents,
  ordinary unused passages and transitive lineage remain excluded.
- Explicitly require the known cross-project budget regression not to report a
  conflict; expected facts, supporting sources and image evidence gates are unchanged.
- Require explicit incompatible evidence before reporting a conflict; unknown
  trigger dates and unproven relationships are not contradictions. Add negative
  definition controls and positive date/condition controls. Only a proposed conflict
  triggers one independent, bounded review of exact authorized excerpts; ordinary
  non-conflict answers do not add a call. Review failures stay technical errors.
- Keep the complete selected comparison/summary evidence set as a joint result,
  even when the generated response anchors only part of it.

## [0.3.1] - Not Released

Its own real-file acceptance exposed a figure-lineage regression: a correct chart
answer lost its selected image companion during final citation pruning. The signed
tag/images and raw failure remain immutable; no GitHub Release was published.

- Finalize successful generated-answer citations from validated emitted source
  anchors, keeping their original numbers. JSON, SSE completion, archives and
  the request ledger use the same final subset; authorization and memory retain
  all context dependencies. Table execution keeps every contributing source;
  refusals, anchorless answers and interrupted streams preserve existing evidence.
- Bind bounded document identity context to the exact authorized document and
  generation for evidence judgment, conflict checks and answer generation, using
  one scoped catalog lookup rather than inferring the subject of "this project"
  from isolated fragments.

## [0.3.0] - Not Released

The signed image/tag was deployed for acceptance, but its own three-round quality
gate failed at 124/126: one answer retained an unused cross-project citation and
another falsely classified different projects as conflicting. No GitHub Release
was published. The tag and original evidence remain
immutable; a passing RC3 run does not override this failure.

- Replace model-written conflict quotations with request-local excerpt selections.
  The server materializes exact original text while retaining source scope,
  provenance validation, the six-excerpt limit and bounded-attempt diagnostics.
  No reindex or public response migration is required.
- Select a newly created library from its confirmed response before closing the
  editor. A slow or failed list refresh no longer leaves immediate uploads pointed
  at the previously selected library or makes a successful creation look failed.
- Fold answer sources with the official shadcn Trace pattern and preview inline
  citations with HoverCard. Preserve per-turn source snapshots, document versions,
  keyboard/touch access and full-source focus return without extra reads. Unify
  suggested prompts and measured stage details with shadcn compositions.
- Add whole-answer copying with temporary confirmation, explicit Clipboard failures,
  per-turn isolation and in-flight deduplication. Group Ask copy/retry/trace actions
  into a quiet icon footer, compact the inline prompt input and remove redundant
  refusal copy while preserving real reasons, evidence and streaming behavior.
- Adopt official shadcn AI Elements for message layout, prompt composition and
  conversation scrolling. Preserve the existing SSE engine, authorized source
  snapshots, retry/cancel semantics and diagnostics; do not invent model reasoning.
- Keep explicit source selection scoped to its turn through streaming completion;
  restore the exact citation focus even when activation does not move browser focus.
  Separate archive restoration from new-message scroll anchors, resize programmatic
  prompt changes and distinguish Ask library loading/errors from a truly empty list.
- Replace NativeSelect with standard shadcn Select compositions across settings,
  libraries, archives and request filters, retaining controlled values and permissions.
- Replace the long workspace settings page with desktop section navigation and
  a mobile selector. Load only the active section; move invitation/key creation
  into dialogs, protect unsaved settings and clear one-time values on dismissal.
  Keep audit records separate and service diagnostics expandable. Reduce repeated
  instructional copy with keyboard/touch-accessible help, retaining critical
  permission, privacy, error and delivery-state information.
- Redesign the public homepage around a local, read-only answer/source/trace example,
  current product captures and self-hosted deployment. Adopt the selected Uno
  diagonal-weave symbol with a transparent SVG master, positive/reversed assets,
  16/32px favicon tiles and an opaque Apple touch icon; no fixed teal accent.
- Harden UI acceptance details: name icon-only navigation and combobox controls,
  add a keyboard bypass, improve small-text contrast, and allow keyboard scrolling
  of email delivery records. Keep failed library reads distinct from empty results.
- Unify account entry, invitation, email access and first-password layouts with
  accessible field feedback, stable waiting states and existing token/auth guards.
- Refine workspace and document-access dialogs, member filtering, retry feedback,
  menu touch targets and bounded scrolling. Prevent collapsed navigation labels
  from intercepting workspace clicks; keep permission writes and projection semantics unchanged.
- Add built-in tweakcn Vercel (default), Claude and Violet Bloom theme presets,
  with local fonts, theme previews, independent light/dark/system mode and a live
  0–8px radius slider with 0.5px steps and exact input. Migrate saved radius presets,
  restore preferences before rendering and synchronize tabs;
  diagnostic status colors remain independent of palette selection. No runtime
  theme/CDN requests are required.
- Simplify application navigation and library layout with a narrower, searchable,
  independently collapsible library sidebar. Preserve existing document actions.
- Use theme-primary styling for library creation, uploads and form confirmations;
  keep refresh/filter/settings secondary and deletion destructive. Improve the
  readability of library policy labels without changing technical-data typography.
- Standardize ordinary form controls on shadcn/ui base-nova Slider, RadioGroup,
  Checkbox, Switch and Select. Preserve scoped form writes, disabled states,
  keyboard behavior and theme-aware menus; no additional UI framework.
- Improve large-text layout in appearance, login and the library workbench: wrap
  primary actions and filters, retain readable statistics, and prevent decorative
  theme previews from squeezing their labels.
- Keep workspace creation, notification recipient rows and pending Ask turns usable
  on trusted HTTP LAN previews via cryptographic UUID generation when the browser's
  secure-context-only `randomUUID` method is unavailable. Production still requires HTTPS.
- Refine Ask into an unframed reading layout with on-demand responsive source
  details and larger interaction targets. Show source-version snapshots without
  guessing the current version; keep received answers visible after stream errors.
- Preserve local turn and Markdown renderer identities through completion so
  closing a source panel can restore citation focus even during a streamed answer.
- Present stage timings and model usage earlier in request details, label the
  sequential waterfall explicitly, and keep retrieval scores in their native scale.
- Unify operations, archive reading and grouped workspace settings. Keep unknown
  metrics and stale probes explicit; preserve request filters, retry actions,
  historical source snapshots and the separate audit/CSV destination.
- Mount login credential fields after hydration so password-manager icons cannot
  invalidate the server-rendered form and trigger root-script recovery warnings.
  Keep the page shell and appearance bootstrap server-rendered; show an explicit
  JavaScript requirement instead of a credential-submitting no-script fallback.
- Keep login submissions POST-only;
  support an explicit development-only origin allowlist for trusted LAN previews.
- Reuse the complete local Compose data/services with source-mounted Web hot reload
  and watched Worker/control processes via `pnpm dev:full`; preserve existing data
  and accounts instead of starting a separate UI-only database.
- Add latest-task filters and per-file upload submission results. Keep asynchronous
  acceptance distinct from completed indexing, and retain failures and original
  library scope while navigating between libraries.
- Distinguish initial document loading and failed reads from truly empty libraries;
  show unknown counts and allow in-place retry without clearing cached rows on refresh.
- Organize document details around active/desired versions, files, jobs, version
  history and parser diagnostics, preserving authorized lifecycle actions.
- Record per-attempt LLM token usage for routing, rewriting, evidence assessment,
  table planning and answer generation. Share the safe snapshot across Ask traces,
  archives and operational request details; missing usage stays unknown, not zero.
- Preserve usage through temporary-session archival, failed attempts, retries and
  cancellation. Keep the existing generation retry policy and content privacy boundary.
- Report Rerank configuration readiness separately from request-level execution.
- Apply migration `0032_ask_model_usage` before upgrading. Streamed usage is requested
  by default; set advanced `AI_INCLUDE_USAGE=false` only for incompatible endpoints.
  The themed UI and token accounting are deployed in `0.3.0-rc.2` on the reference
  instance; the new conflict-selection protocol awaits candidate acceptance. This is
  not a stable promotion: the RC1 three-round quality gate remains 125/126,
  blocked by #231. See the [candidate report](https://github.com/codexlin/UnoRAG/blob/c0346cc2965236362194316499dd80ca92f5a353/docs/evidence/2026-11-15-v0.3.0-rc-closeout.md).

## [0.2.11] - Acceptance Pending

Signed images from `288677a` were deployed to the Hong Kong reference instance on
2026-11-12. Upgrade smoke, 7/7 fresh ingestion and 34 browser checks passed. The raw
three-round matrix is 122/126: three quarter-expression lexical failures and one
real conflict-quote validation failure. No formal Release or stable promotion is
approved; see the [original acceptance report](https://github.com/codexlin/UnoRAG/blob/bcd4203901d6f491616d79d695a9ff23f8dcf453/docs/evidence/2026-11-12-v0.2.11-release-closeout.md).

### Fixed

- Treat the ParserProvider total deadline as terminal `parser_budget_exhausted`, not
  a transient error that can restart staging and submit another external task. Keep
  bounded in-budget request retries and explicit cancellation semantics unchanged.
- Emit safe budget-exhaustion diagnostics and explain remote-task uncertainty before manual retry.
- Preserve the last observed Job stage/timestamps at batch wait timeout, bound polling
  by the remaining budget, and block further stability rounds when the corpus is incomplete.
- Verify actual document readiness, including supporting sources, when reusing an
  evaluation library instead of manufacturing completed jobs.

### Maintenance

- Run the same complete read-only CI gates on release-branch pushes. Keep protected
  branch requirements intact; queued checks are never reported as passing.

### Upgrade notes

- Drain unfinished DBOS jobs and retain a verified backup before changing application
  version. Existing active generations are not reindexed automatically.
- A local parser budget failure does not confirm remote cancellation. Check the
  provider task before manually retrying; upstream long-running tasks remain under investigation.

## [0.2.10] - Acceptance Pending

Signed images deployed to the Hong Kong reference instance on 2026-11-12, but the
fresh-ingestion gate exceeded its unchanged 900-second batch deadline. The three-round
matrix is 87/126; no formal Release is published. The
[original report](https://github.com/codexlin/UnoRAG/blob/288677a217c4ac788e91d6083079d3f1a0d6fd1c/docs/evidence/2026-11-12-v0.2.10-release-closeout.md)
remains unchanged in history.

The evaluation readiness correction made after this tag is included in 0.2.11,
not in the 0.2.10 images. The original failed matrix and its classifications remain unchanged.

### Fixed

- Use request-local evidence references for sufficiency, refusal review and conflict checks,
  then strictly restore canonical source IDs. Invalid references still fail closed; no reindex is required.
- Preserve completed Judge substage attempts/timings and distinguish local evidence validation
  from structured-request and unknown errors in JSON/SSE, the run ledger, logs and diagnostics UI.
- Keep unknown errors unclassified instead of guessing a provider failure. Existing request
  retry policy and evidence-provenance checks are unchanged.

## [0.2.9] - Acceptance Pending

Built and deployed to the Hong Kong reference instance on 2026-11-11. The GitHub Release
remains draft: a live Judge failure blocks the quality gate; see [#231](https://github.com/codexlin/UnoRAG/issues/231).

### Added

- Manage alert email recipients, severity and recovery notifications in Workspace settings,
  with per-recipient delivery history and test mail.
- Send HTML/plain-text invitations, existing-account sign-in links and password resets
  through Resend HTTPS. Registration remains invitation-only.

### Fixed

- Fence concurrent invite acceptance, credential changes, expired account links and
  password-reset/session-issuance races. Existing members must verify their password
  when joining another workspace; invitations cannot replace it.
- Keep notification retries scoped, idempotent and content-stable; redact provider errors
  and distinguish service acceptance from inbox delivery.
- Include the reviewed pilot evidence, parser/evaluation contract and dependency maintenance
  updates made after v0.2.8.

### Upgrade notes

- Back up and drain DBOS before applying forward-only migrations 0028–0031. Existing
  document generations are not automatically reindexed.
- Configure transport credentials server-side and account-link origin via `APP_BASE_URL`.
  Save recipients in the application; old global recipient/toggle settings are not imported.
- Account mail is bounded request/`after` work, not a durable mail queue. A process interruption
  can require another link request. Alert mail retains durable retries.

## [0.2.8] - 2026-11-10

### Fixed

- Keep document versions and original downloads aligned through replacement, failed
  replacement, and reindexing. Retain the active version until the new version is ready.
- Recover from failed permissions and Ask settings requests without carrying stale
  state into another document or conversation.
- Keep the first knowledge-library render consistent when the layout fetches the
  library list before the page bundle loads.
- Preserve source qualifiers and exact entity names in answers. Check those boundaries
  in the evaluation suite while accepting equivalent wording and numeric notation.

### Upgrade notes

- Drain unfinished document jobs before upgrading and retain the previous image
  manifest for application rollback. This release includes migration
  `0027_document_version_source_metadata` for version-specific filenames and MIME types.
  Existing active generations are not reindexed automatically.

## [0.2.7] - 2026-11-07

### Fixed

- Match namespaced Service Key principals safely in the active document catalog without
  casting them to UUIDs or inheriting a user ACL from a matching UUID suffix.
- Resolve named documents and policy identifiers against authorized active-version metadata;
  preserve source scope instead of substituting similar documents or operation phases.
- Answer bounded complete-heading queries from parser outlines with verifiable source citations,
  and retain MinerU figure captions and footnotes with their lineage.
- Keep ordinary sufficiency, minimal evidence selection and refusals independent from conflict
  verification. Fact/follow-up answers can surface unresolved same-scope provisions using
  validated original excerpts instead of silently choosing one conclusion.
- Separate internal source tokens from clause and row numbers, validate generated citations,
  and expose content-minimized citation and Judge stage diagnostics.

### Evaluation and upgrade notes

- Preserve versioned machine results and separate per-answer review. The expanded mixed-file
  matrix includes source constraints, scope-specific provisions, ambiguity and unsupported questions.
- Existing active generations are not patched in place. Reindex through the normal lifecycle
  to obtain new document identity/outline metadata; drain unfinished jobs before upgrading.
- No database schema or public Knowledge API change. Conflict verification is bounded to retrieved
  evidence for fact/follow-up paths, not global contradiction detection or a replacement for expert review.
- The final signed images passed Hong Kong acceptance: 25 fresh uploads and matching originals,
  three 95-case rounds (285/285), 8 lifecycle checks, 36 browser checks and 3 real SSE checks.
  Isolated install, upgrade/rollback, 29 isolation cases, dependency/provider faults and restore
  drills also passed. See the [version-bound report](https://github.com/codexlin/UnoRAG/blob/0d52120e15943ada7740493717559b22ec47ad2d/docs/evidence/2026-11-07-v0.2.7-release-closeout.md)
  for retained failures, review boundaries and capacity limitations.

## [0.2.6] - Not published

- The immutable build was rejected by the fresh-install Public API Ask smoke gate before
  production deployment. A Service Key principal was incorrectly cast to UUID in the new
  document catalog query. The tag and image digests remain unchanged for traceability;
  use the later accepted release, not these artifacts. Tracked in
  [#209](https://github.com/codexlin/UnoRAG/issues/209).
- The evidence-quality changes originally prepared for this version are carried forward
  in the accepted 0.2.7 release above; Hong Kong stayed on 0.2.5 until that release passed acceptance.

## [0.2.5] - 2026-11-06

### Fixed

- Wrap long answer text, links, and inline code without clipping; preserve scrollable,
  copyable fenced code with or without a language label.
- Print sanitized ACR push diagnostics before propagating the original failure or timeout
  status; do not continue mirroring or record a failed target digest.
- Mirror only the selected runtime platform to ACR instead of an OCI index containing
  unsupported artifact manifests; preserve canonical SBOM/provenance in GHCR.

## [0.2.4] - 2026-11-06

### Added

- Workspace administrator request records with scoped filters, safe stage diagnostics and correlated
  error-response Request IDs; optional offline Ragas semantic evaluation remains outside the product runtime.

### Fixed

- Enforce one parser Provider budget across submission, polling and result consumption, abort
  stalled HTTP requests/bodies, and bound best-effort cancellation without changing routing or quality gates.
- Keep ingestion polling from cancelling the authoritative post-create library refresh, so a
  newly created library remains selected while other documents are indexing.
- Record PDF analysis, submission, observed task wait, result retrieval/conversion, and application
  poll/retry counts separately; correlate parser status logs without exposing full Provider task IDs.
- Preserve bounded comparison evidence and figure lineage, and expose correlated failed Qdrant
  operations and partial Ask graph timings without adding automatic read retries.
- Preserve sanitized, nonretryable Public API authorization denials instead of reporting retryable 502 errors.
- Distinguish Judge outages from insufficient evidence in JSON/SSE messages, stage diagnostics, traces,
  metrics and the Ask run ledger; retain bounded retry metadata and fail fast on nonretryable Provider errors.
- Allow explicitly declared, fact-bound corroborating sources in golden cases while retaining primary-source,
  fact-coverage and citation gates; operational refusals no longer pass negative-case evaluation.
- Revalidate Ask identity and evidence at model/output checkpoints and authorize provenance-backed
  archived and temporary history before reuse, preserving transitive source dependencies.
- Isolate browser generation attempts from stale stream callbacks and batch token updates without
  losing received text on cancellation or failure.
- Keep the initial Ask hydration snapshot stable when parent queries populate the shared cache
  before the Suspense subtree hydrates.
- Reject multiple files in one document replacement request and verify exact generation record
  manifests on ingestion retries instead of relying only on point counts.
- Honor bounded Provider Retry-After hints without retrying early, retain cancellation/deadline
  limits, and add jitter to transient Embedding/Rerank retries.
- Recover trusted temporary-memory provenance during archiving so verified follow-ups keep their
  context; edited or expired exchanges remain view-only rather than trusting client metadata.
- Start a clean conversation on library changes and ignore archive responses from the old context.
- Let in-flight answers finish with already admitted source versions after normal publication,
  while still enforcing current ACL, deletion, and active-only evidence for new requests.

### Compatibility notes

- Historical answers without verifiable provenance remain viewable but are not reused as model
  memory. Authorization checkpoints do not recall content already delivered before revocation.
- Pre-upgrade unfinished staging generations without manifests fail closed; submit a fresh
  replacement/reindex if needed. Drain existing jobs before upgrading as usual.
- Changes are not a new release or proof of deployment acceptance; validation remains bound to
  the tested candidate and environment.
- Production dependency audit passed for this candidate after reviewed dependency updates;
  rerun the audit and release gates for the final release artifact. Three development-only
  advisories remain outside the production dependency tree.

## [0.2.3] - 2026-09-25

UnoRAG 0.2.3 is a release-confidence maintenance update. It does not change the public Knowledge
API contracts, retrieval behavior, database schema, or required production configuration.

### Added

- A version-bound release gate for immutable candidate manifests, Provider fault injection,
  digest-pinned upgrade and application rollback, destructive backup/restore drills, and final
  lifecycle invariants.
- Explicit evidence for ARM development-host platform emulation. Emulated runs remain limited to
  functional and recovery validation and cannot be used as production capacity evidence.

### Changed

- Manual candidate publishing now defaults to GHCR only. ACR mirroring requires an explicit opt-in,
  while stable tags continue to mirror automatically when the complete ACR secret set is present.
- ACR pull and push operations have bounded timeouts so an unavailable mirror cannot consume the
  entire image-release workflow window.

### Validation

- The final code candidate passed a clean isolated install, candidate upgrade, `0.2.2` application
  rollback, and candidate re-upgrade cycle, plus LLM and parser fault injection, active-version
  preservation, and a destructive backup/delete-volumes/restore drill.
- The restore drill observed zero data loss, restored the stack in 50 seconds, and finished with
  zero dead jobs, stuck jobs, or pending ACL projections.

### Upgrade notes

- Existing `v0.2.2` deployments use the normal digest-manifest upgrade path. No database migration
  or configuration change is required.
- Public `POST /api/v1/retrieve` and `POST /api/v1/ask` contracts are unchanged.

## [0.2.2] - 2026-09-20

UnoRAG 0.2.2 is a production-hardening release for private deployments. It strengthens native
alerting, login and API security, and long-term maintainability without changing the public
Knowledge API request or response contracts.

### Added

- Configurable Ask P95 alert thresholds, minimum sample counts, consecutive-breach and recovery
  windows, and persisted alert streaks so transient samples do not page operators and recovered
  incidents close correctly.
- Redis-backed login throttling and public Knowledge API rate limiting, with fail-closed production
  behavior when the shared limiter is unavailable.
- A server-side session registry that immediately revokes existing sessions after password changes,
  administrator recovery, user disablement, or credential replacement.
- Production security headers covering CSP, HSTS, clickjacking, MIME sniffing, referrer policy, and
  browser capability restrictions.
- Deployment contract tests that keep Compose and Helm runtime settings aligned.

### Changed

- Split deployment configuration into a concise common file and an optional advanced file. Existing
  values are migrated and preserved by the standard install and upgrade scripts.
- Removed the retired legacy Ask policy, proxy, and write-permission runtime paths after migrating
  persisted Ask profiles to the current TypeScript contract.
- Split the Library workspace, Ask workspace, ingestion transaction implementation, and Drizzle
  schema into domain-owned modules while retaining their existing public import surfaces.

### Upgrade notes

- The normal digest-manifest upgrade path applies two forward-only migrations for persisted alert
  streaks and normalized Ask profiles. Take the standard pre-upgrade backup; no manual SQL is needed.
- Redis is required for production authentication and public API rate limiting. The bundled Compose
  topology already provides it; external deployments must configure the shared Redis endpoint.
- Public `POST /api/v1/retrieve` and `POST /api/v1/ask` contracts are unchanged.

## [0.2.1] - 2026-09-19

UnoRAG 0.2.1 is a focused DOCX parser security maintenance release. It contains no public API,
schema, retrieval, or product UI changes.

### Security

- Updated Mammoth from `1.12.2` to `1.12.3`. The upstream fix prevents excessive regular-expression
  backtracking when a maliciously crafted DOCX contains an unterminated string with many escape
  sequences, reducing the risk of parser CPU denial of service.

### Upgrade notes

- Existing `v0.2.0` deployments can use the normal digest-manifest upgrade path. No database
  migration or configuration change is required.
- Public `POST /api/v1/retrieve` and `POST /api/v1/ask` contracts are unchanged.

## [0.2.0] - 2026-09-19

UnoRAG 0.2.0 turns complex-document quality from an aggregate test result into explicit release
contracts. It also completes the administrator-facing audit and recovery loop for library deletion.
The public Knowledge API request and response contracts remain unchanged.

### Added

- Independent release scorecards for cross-page tables and low-contrast scanned documents. Missing
  required dimensions, a single failed case, incorrect evidence type, or cross-document citation now
  fails the release instead of being hidden by an average.
- Parser-provider scorecards covering file completion, partial results, failed pages, warnings,
  parsing P50/P95, downstream question quality, document recall, and citation precision.
- Real-file golden coverage for both cross-page row boundaries and cross-page OCR facts: 36 positive
  cases and 5 refusal cases across seven Markdown, DOCX, and PDF fixtures.
- Library create, update, synchronous delete, asynchronous delete, failure, and retry audit events
  linked by request ID, plus an administrator-visible idempotent recovery action for failed deletion.

### Changed

- Deterministic table lookup accepts a bounded list of up to 50 exact values, allowing one question
  to retrieve adjacent rows split across pages or row-group records without weakening table evidence.
- Citation precision is now a hard global gate. Any citation from a document other than the declared
  golden source fails that case even when the answer text is otherwise correct.
- Provider parsing latency falls back to the existing durable job-stage waterfall when a parser does
  not report its own latency. Benign partial-parser warnings remain visible without blocking a release;
  failed pages, missing reports, and non-completed jobs still fail closed.
- Applied controlled patch updates for JSZip, Lucide React, Zod, Biome, and the Langfuse client. The
  OpenTelemetry family remains coordinated to avoid incompatible mixed-version updates.

### Validation

- A fresh local production stack ingested all seven real files through Tencent COS, TypeScript
  parsers, and the configured 302.AI MinerU provider. All 36 positive and 5 refusal cases passed.
- Cross-page table and low-contrast scan scorecards both reached 100% fact coverage, document recall,
  citation precision, and expected evidence-type accuracy; cross-document citation rate was 0%.
- Provider reports covered all seven files with zero missing reports and zero failed pages. Observed
  parsing P50 was 22.981 seconds for 302.AI MinerU and 262 milliseconds for native TypeScript parsing
  in the recorded local environment.

## [0.1.4] - 2026-09-14

UnoRAG 0.1.4 is a least-privilege and runtime-image security hotfix for the native operations
dashboard introduced in 0.1.2. It supersedes the unpublished 0.1.3 release candidate, whose
security gate stopped before signing or release publication.

### Fixed

- The DBOS control process can read the privacy-safe Ask and job execution-stage tables required to
  refresh operational signals and stage latency summaries.
- Runtime role verification now fails the install or upgrade when either diagnostic read grant is
  missing.
- The real PostgreSQL integration suite validates effective role privileges in addition to static
  deployment SQL contracts.

### Security

- All four published Node runtime image families explicitly install the current Debian
  `libpcre2-8-0` security revision, addressing CVE-2026-86145 and CVE-2026-89161.
- Release-safety tests ensure the web, migrator, operations, and DBOS worker image paths continue
  to receive the package update before publication.

### Validation

- 51/51 real PostgreSQL, Qdrant, and Redis integration tests passed with zero skips.
- Repository tests, 378 TypeScript core tests, lint, type checking, production build, image build,
  secret scanning, and protected-branch CI passed.
- The same grants restored consecutive observability cycles on UnoRAG-HK; lifecycle inspection
  returned zero dead, stuck, deleting, cleanup-error, tombstone, and ACL-projection rows.

Public `POST /api/v1/retrieve` and `POST /api/v1/ask` contracts are unchanged. No schema migration
is required.

## [0.1.2] - 2026-09-10

UnoRAG 0.1.2 is an observability and reliability patch for private deployments. It adds native
diagnostic waterfalls for document ingestion and Ask execution, while tightening cleanup and error
classification around failed document parsing.

### Added

- Native ingestion and Ask stage waterfalls with queue, parsing, indexing, retrieval, generation,
  and end-to-end timing in the operations and document views.
- Actionable recent-error diagnostics with stable error codes, sanitized detail, recovery guidance,
  and correlated request, workflow, job, document-version, and trace identifiers.
- Release and runtime metadata in the operations surface so administrators can bind diagnostics to
  the exact application build.

### Fixed

- Generation cleanup no longer requests a PostgreSQL row lock through the least-privilege active
  generation view; document-level advisory and row locks continue to serialize activation safely.
- Empty text documents and invalid UTF-8 now preserve `document_ingest_empty` and
  `document_parse_invalid` instead of collapsing into a generic worker failure.
- Local Compose builds no longer report a stale hard-coded development version.

### Validation

- 216 static tests, 353 TypeScript core tests, and 50 real PostgreSQL/Qdrant/Redis integration tests
  passed with only environment-dependent cases skipped in the non-integration suites; all
  deterministic build, lint, type, license, asset, NOTICE, and dependency-audit gates passed.
- A fresh isolated Compose installation passed the full product smoke flow, parser-failure cleanup,
  worker/Qdrant restart recovery, desktop and mobile browser checks, and a seven-file real MinerU
  matrix with 33/33 positive and 5/5 refusal cases.

Public `POST /api/v1/retrieve` and `POST /api/v1/ask` contracts are unchanged.

## [0.1.1] - 2026-09-09

UnoRAG 0.1.1 is a security and maintenance release for private deployments. It strengthens the
first-run administrator flow and refreshes the supported web, AI, parsing, workflow, and developer
toolchain dependencies without changing the public Knowledge API contracts.

### Added

- A unique, cryptographically generated initial administrator password for every new installation,
  written only to the local bootstrap credential file with owner-only permissions.
- A mandatory first-login password-change flow, including a dedicated authenticated endpoint,
  guarded application routing, session state, and audit event.
- A shared password policy for administrator bootstrap, recovery, invitations, and password changes:
  7 to 256 characters with at least one uppercase and one lowercase letter.

### Changed

- Updated Next.js, AI SDK, LiteParse, DBOS, LangChain Core, Base UI, TanStack Query, Lucide, Motion,
  Zod, and the supported development toolchain to their validated patch or minor releases.
- Updated one-click installation, production bootstrap, administrator recovery, pilot smoke tests,
  and deployment documentation for the generated initial credential and first-login flow.

### Security

- Removed the shared default administrator credential from new installations.
- Patched audited transitive `qs`, `@xmldom/xmldom`, and `fast-uri` vulnerabilities; the production
  dependency audit and GitHub Dependabot alert set are clean at release preparation time.

### Upgrade notes

- Existing administrators are not forced to rotate their password by the migration. The mandatory
  change applies to newly bootstrapped or explicitly reset administrator credentials.
- The database migration is forward-only. Application rollback follows the documented image
  rollback procedure and does not reverse schema migrations.
- Public `POST /api/v1/retrieve` and `POST /api/v1/ask` request and response contracts are unchanged.

## [0.1.0] - 2026-08-23

UnoRAG 0.1.0 is the first stable, fully open-source release of the TypeScript runtime. It targets one
isolated private deployment per customer, with workspaces for internal departments, projects, and
permission boundaries.

### Added

- Next.js product and Knowledge API as the only browser and external application boundary.
- Organization, workspace, member, role, principal, group, document ACL, service-key, and audit
  controls with scoped PostgreSQL queries and Qdrant filters.
- Durable DBOS workflows for upload, replace, reindex, ACL projection, delete, cleanup, retry,
  cancellation, reconciliation, and atomic generation activation.
- TXT, Markdown, DOCX, digital PDF, scanned PDF, and complex PDF routing through LiteParse and
  optional MinerU providers.
- DocumentIR and TableIR with page, section, table header, unit, row-group, source, and quality
  metadata.
- Policy-driven structural, recursive, fixed-window, and optional semantic chunking, plus layered
  storage for complete tables, summaries, and row groups.
- Dense retrieval, optional reranking, application-level BM25 + RRF for small and medium libraries,
  deterministic table execution, and source-mapped citations.
- LangGraph.js Ask orchestration for routing, planning, rewriting, retrieval, evidence judgment,
  clarification, refusal, table execution, and SSE generation.
- Shared, abort-aware LLM concurrency and bounded backpressure with Prometheus metrics.
- Conversation continuation and archives, native operations views, OpenTelemetry Ops Stack,
  metadata-only Langfuse export, versioned prompts, and evaluation gates.
- Local filesystem and Tencent COS document storage, Compose reference deployment, Helm starter,
  backup/restore, forward-only migration, application rollback, and lifecycle inspection tools.
- Four digest-pinned, non-root runtime images with Trivy gates, SPDX SBOM, SLSA provenance,
  third-party notices, and GitHub OIDC Cosign signatures. GHCR is the primary registry and ACR is an
  optional mirror.

### Stable public contracts

- `POST /api/v1/retrieve`
- `POST /api/v1/ask`
- Digest-pinned Compose release manifests and the documented backup, restore, upgrade, and
  application rollback procedures.

Workspace-internal browser APIs are not public compatibility contracts unless explicitly documented
in [`docs/INTEGRATION.md`](./docs/INTEGRATION.md).

### Known limitations

- OIDC/SSO and SCIM are not included. The release provides local administrator authentication,
  member invitations, roles, and a break-glass administrator recovery path.
- The default product boundary is one isolated deployment per customer, not a shared public
  multi-tenant SaaS or multi-region active-active service.
- The Helm chart is a starter and does not yet include built-in NetworkPolicy, PDB, HPA, or
  digest-native values for every runtime image.
- Application-level BM25 + RRF is intended for small and medium libraries. Native sparse retrieval
  has not been adopted without customer-corpus evidence.
- ChartIR and chart-value reasoning are not implemented. Complex PDF acceptance currently proves
  routing, structural parsing, and narrative recovery rather than numeric chart extraction.
- Documents, Versions, and Jobs remain workspace-internal APIs rather than stable public v1
  lifecycle contracts.
- Very large transactional tables are intentionally not treated as document chunks or an embedded
  SQL engine; query the source database or expose a dedicated governed tool.
- Capacity and production approval remain environment-specific. The published single-host results
  do not certify arbitrary models, parser providers, hardware, replica counts, or customer data.

### Install and upgrade

- New local evaluations can use [`./start.sh`](./start.sh).
- Production installations must use a release asset's digest-pinned manifest and follow
  [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md).
- Existing RC deployments use the forward-only upgrade and application rollback process in
  [`docs/RELEASE.md`](./docs/RELEASE.md). Database migrations are not rolled back.

[0.2.8]: https://github.com/codexlin/UnoRAG/releases/tag/v0.2.8
[0.2.7]: https://github.com/codexlin/UnoRAG/releases/tag/v0.2.7
[0.2.5]: https://github.com/codexlin/UnoRAG/releases/tag/v0.2.5
[0.2.4]: https://github.com/codexlin/UnoRAG/releases/tag/v0.2.4
[0.2.2]: https://github.com/codexlin/UnoRAG/releases/tag/v0.2.2
[0.2.1]: https://github.com/codexlin/UnoRAG/releases/tag/v0.2.1
[0.2.0]: https://github.com/codexlin/UnoRAG/releases/tag/v0.2.0
[0.1.4]: https://github.com/codexlin/UnoRAG/releases/tag/v0.1.4
[0.1.2]: https://github.com/codexlin/UnoRAG/releases/tag/v0.1.2
[0.1.1]: https://github.com/codexlin/UnoRAG/releases/tag/v0.1.1
[0.1.0]: https://github.com/codexlin/UnoRAG/releases/tag/v0.1.0
