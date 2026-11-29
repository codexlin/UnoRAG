# ADR-0010: Deployment-owned network boundaries and removal of in-app egress gates

- Status: Accepted
- Date: 2026-11-29
- Scope: network/egress ownership, parser routing policy, library `parse_preference`, and Ask/Ingest VLM boundaries
- Supersedes: the in-app egress gate and `local_only` policy sections of [ADR-0002](./0002-mineru-complex-pdf.md) (`EXTERNAL_PARSER_ALLOWED`, `parse_preference=local_only`, and Ask-time `local_only_policy` VLM blocking) and the `external_parser_allowed` clause of [ADR-0005](./0005-typescript-core-runtime.md)
- Preserves: double-layer ACL/scope isolation, Staging/Active atomic switching, least-privilege credential & runtime-role isolation, SSRF & key-to-URL binding protections, metadata-only observability, and Apache-2.0 open source

## Context

Earlier ADR-0002 and ADR-0005 revisions added application-layer egress gates — specifically the deployment boolean `EXTERNAL_PARSER_ALLOWED`, internal `ParserDeploymentPolicy` (`strict-private` / `private-preferred` / `cloud-allowed`), and the library-level `parse_preference=local_only` toggle (which was also reused to block Ask-time VLM figure reading).

In real private deployments, this responsibility split is inverted:

1. **Operators control data residency at the deployment and network layers.** A private enterprise deployment points `LLM_BASE_URL`, `EMBEDDING_BASE_URL`, `RERANK_BASE_URL`, `VLM_BASE_URL`, and `MINERU_SELF_HOSTED_URL` at internal services (vLLM, Ollama, self-hosted MinerU, internal multimodal VLM) and enforces outbound restrictions via VPC firewall rules, egress proxies, or Kubernetes `NetworkPolicy`.
2. **In-app "external vs local" heuristics are misleading and redundant.** Requiring `EXTERNAL_PARSER_ALLOWED=true` after an operator has already explicitly configured `MINERU_PROVIDER=302ai` and provisioned `MINERU_API_KEY` adds friction without adding a real network boundary. Conversely, treating VLM calls as implicitly "external" breaks private deployments running self-hosted multimodal models inside their own VPC.
3. **Library intent should describe parsing and indexing quality, not network topology.** End users creating a knowledge library choose how thoroughly documents are parsed (`auto` vs `quality`, scan OCR handling, and opt-in visual figure indexing), while deployment operators control which infrastructure endpoints back those capabilities.

## Decision

1. **Network egress and data residency belong strictly to deployment configuration and infrastructure.**
   - Application code does not classify model or parser endpoints as "in-domain" vs "out-of-domain" or gate configured services behind an extra in-app egress boolean.
   - Operators achieve zero-egress private deployments by binding all model and parser URLs to internal/self-hosted services (or leaving optional providers unconfigured) together with host/network egress policies.
2. **Retire `EXTERNAL_PARSER_ALLOWED` and `ParserDeploymentPolicy`.**
   - Remove `EXTERNAL_PARSER_ALLOWED` from Worker runtime, provider health checks, Docker Compose, Helm templates/values, and `runtime.advanced.env.example`, and add it to `retired_runtime` in `deploy/compose/scripts/init-config.sh`.
   - Configuring `MINERU_PROVIDER=302ai` with `MINERU_API_KEY` (or `MINERU_PROVIDER=self_hosted` with `MINERU_SELF_HOSTED_URL`) directly enables that MinerU provider.
   - `ParserRouter` routes purely on format support, OCR capability, document complexity signals, and provider preference (`liteparse` fast path vs configured `mineru` enhanced path); `scan_handling=disabled` stays text-only on LiteParse.
   - Existing security controls on `MinerU302Provider` (HTTPS allow-listed result hosts, no Bearer header forwarding to result downloads, manual redirect rejection, bounded ZIP extraction) remain strictly enforced.
3. **Simplify library `parse_preference` to parsing quality intent (`auto` | `quality`).**
   - Remove `local_only` from library API write validation and the library editor UI.
   - Legacy database rows or historical job payloads that still store `parse_preference="local_only"` project cleanly to `"auto"` on read without requiring a destructive data migration.
4. **Gate Ask-time and ingest-time VLM solely on explicit configuration, library opt-in, and document ACLs.**
   - Ask-time on-demand figure reading runs when `VLM_ENABLED=true` (via organization settings or deployment env) after full tenant, workspace, active-version, document ACL, and byte-limit verification — with no `local_only_policy` block.
   - Opt-in ingest-time visual figure indexing (`libraries.figure_caption_enabled`, default `false`) runs on `dbos-worker` whenever enabled for a library and deployment `VLM_MODEL` is configured, using deployment-level `VLM_*` env vars only so `unorag_worker_login` remains strictly isolated from `app.organization_model_settings`.
5. **Preserve actual security boundaries unchanged.**
   - Double-layer authorization (mandatory Qdrant filter + `assertAuthorizedHits`), Staging/Active atomic switching, least-privilege DB roles (`unorag_web` vs `unorag_worker` vs `unorag_dbos`), secret isolation (no credentials in ConfigMap/DBOS payloads/logs/UI), key-to-URL binding, SSRF/DNS/redirect validation on model probes, and metadata-only observability remain non-negotiable invariants.

## Consequences

- Deployment configuration is simpler and matches real private-deployment operations (no redundant `EXTERNAL_PARSER_ALLOWED` toggle, no `local_only` confusion with self-hosted VLMs).
- Upgrading existing instances requires no destructive migration for `parse_preference`; `init-config.sh` automatically strips retired `EXTERNAL_PARSER_ALLOWED` from `runtime.advanced.env`.
- Document parse status continues to display the actual parser that executed (`LiteParse`, `自建 MinerU`, `302 云解析`, etc.) as factual provenance without claiming network-locality guarantees.
