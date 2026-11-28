# UnoRAG 系统架构

本文描述当前产品运行时。迁移过程和被取代的设计保存在 [`adr/`](./adr/)，不作为操作指南。

> **快速目录**：[系统边界](#系统边界) · [职责所有权](#职责所有权) · [Web 请求与状态边界](#web-请求与状态边界) · [请求安全](#请求安全) · [文档生命周期](#文档生命周期) · [解析与切分](#解析与切分) · [检索与问答](#检索与问答) · [可观测性边界](#可观测性边界) · [部署模型](#部署模型)

## 系统边界

UnoRAG 是可私有化部署的知识产品，也提供可嵌入的 Knowledge API。浏览器通过 Session、
客户应用通过 Service Key 进入同一个 Next.js 产品边界。Worker 和数据存储永远不是公网入口。
当前默认交付模型是一位客户一套独立实例；Organization 表示该客户企业，Workspace 用于企业内部
部门、项目和权限隔离，而不是让互不相关的客户共享一个公网 SaaS 实例。

账号邮件由 Web 服务端通过 Resend HTTPS 发送；告警邮件由 control 使用持久化投递账本发送。
两者共享部署级传输配置，不共享收件人和敏感载荷。注册保持邀请制；邮箱登录/密码重置只消费
PG 中绑定现有账号、密码版本和作用域的一次性令牌，不把邮件凭据写入告警、日志或可观测载荷。

```mermaid
flowchart TB
    Browser["UnoRAG Workspace"] --> Web
    Client["Customer application over HTTP"] --> Web
    Web["Next.js product + Knowledge API"]
    Worker["DBOS durable worker"]
    Parser["LiteParse / MinerU ParserProvider"]
    PG[("PostgreSQL app schema")]
    QD[("Qdrant scoped projections")]
    Redis[("Redis sessions, rate limits, Ask memory")]
    Files[("Document object storage")]
    Models["LLM / embedding / rerank"]

    Web --> PG
    Web --> QD
    Web --> Redis
    Web --> Models
    Web --> Files
    Worker --> PG
    Worker --> QD
    Worker --> Files
    Worker --> Parser
    Worker --> Models
```

仓库中没有内部 FastAPI 产品服务、outbox Worker、Python 生命周期 Worker 或单独维护的客户端运行时。

## 职责所有权

| Component | Owns | Must not own |
|---|---|---|
| Next.js | auth, organizations, workspaces, RBAC/ACL, libraries, documents, versions, jobs, audit, conversations, Retrieve/Ask, LangGraph | background execution or unscoped vector access |
| DBOS worker | durable ingest, ACL projection, deletion, cleanup, retries, cancellation and progress | user sessions, membership, library authorization decisions |
| PostgreSQL `app` | the only business source of truth and durable job intent | vector payloads |
| Qdrant | derived chunks, sections, tables, vectors and security payload | active-version authority or product metadata |
| ParserProvider | document analysis and DocumentIR output | business database writes, authorization or activation |

Drizzle is the only application-schema migration owner. Runtime identities are
separate: `unorag_web`, `unorag_worker`, `unorag_migrator`, and the dedicated DBOS
system-database login.

## Web 请求与状态边界

### 会话代理与鉴权入口

`src/proxy.ts` 只在进入 `/app/*` 前快速校验签名 Session Cookie 的格式、签名和有效期，减少无效请求
进入 React Server Component 渲染。它不是完整授权层，也不保护 Route Handler。页面和 API 仍必须通过
服务端 Session/DAL 校验 Redis 活跃 `sid`、PostgreSQL 密码版本、成员关系、Workspace 和权限；所有写操作
都在对应 Route Handler 内再次校验 capability。密码变更由 PostgreSQL 版本使旧 Cookie 失效，登出与
Workspace 切换由 Redis 即时撤销旧 `sid`。

### 前端查询缓存与删除状态机

浏览器中的服务端状态由 TanStack Query React Adapter 管理：

- query key 必须包含 organization 和 workspace，切换 Workspace 时 Session Provider 会重建 Query Client；
- library、document、version 和 health 使用独立 query，不建立第二份全局业务状态；
- mutation 完成后的权威刷新会先取消同 key 的旧请求，避免旧快照覆盖新结果；
- 入库后台轮询合并等待同 key 的在途刷新，不反向取消写操作的权威刷新；
- 文档删除收到 202 后，把服务端 job ID 写入原知识库的 query 缓存，取消旧列表请求；当前列表每 2 秒跟踪
  非终态删除任务，终态停止轮询并刷新知识库计数，失败允许重试。切换知识库不把旧任务结果写入新列表，
  返回原知识库时恢复读取；不会把“已接受”当成“已删除”；
- 整库删除保留当前库及其文档清理任务，直到库列表确认移除；活动任务期间快速刷新，无活动任务时降低
  刷新频率，读取失败有界退避且保留已知状态。删除中的文档列表仅开放原作用域及 ACL 允许的元数据，
  不恢复下载、版本、写入或检索权限；失败清理仍通过已有任务重试入口处理；
- 后台健康探测失败时可以保留上次成功载荷用于诊断，但 readiness 必须立即 fail closed；
- Ask token 流仍使用显式 SSE reducer，因为它是有顺序的事件流，不是普通请求缓存。

### Ask 流式生成、引用收敛与水合一致性

Ask 的每次生成尝试使用独立对象身份，而不是复用会话或 turn ID。取消、文库/会话切换和卸载会使旧尝试
失效，旧 token、错误、结束回调和定时器不得修改新尝试。客户端按短时间窗口或缓冲上限合并 token，
正常完成以服务端最终结果为准，取消/错误刷新已经接收的尾部内容。

生成完成且存在有效句内引用时，最终公开来源保留被引用的候选及其已选中的图像/表格直接血缘配套证据，
配套必须属于同一文档版本与 generation，不做跨文档或传递扩张。保持原编号而不重新编号；JSON、SSE
完成事件、归档和请求台账使用同一子集。流式初始来源仍是候选，中断不伪造成功收敛。没有句内编号时
保留已选来源，不猜测引用；比较/汇总保留整组选定依据，确定性表格保留全部执行贡献证据，拒答来源也不因此缩减。授权检查和记忆
溯源在生成前已捕获完整的新旧上下文依赖，不随展示子集缩减；撤销未展示的上下文来源仍阻止记忆复用。

普通召回也按命中的文档批量读取已授权、生效版本的身份元数据；显式文档定位已经读取的目录直接复用。
身份以 `doc_id + generation_id` 精确匹配，只把有界标题、文件名和文号传给 Judge、冲突核验及生成，
不把未召回章节或整个目录混入事实证据。“本项目”等指代属于各自文档，不能默认跨文档合并。
元数据缺失不按文件名猜测身份，目录不完整则失败关闭；查询继续受原组织、Workspace、ACL 和 active generation 约束。

Ask 的客户端数据面在 SSR/首次水合时使用一致的加载快照，再读取共享 Query cache，避免父级后台查询
先完成而 Suspense 子树尚未水合时，空列表服务端 HTML 与已填充客户端缓存产生结构不一致。公共首页不受此边界影响。

### 事务锁序与软删除 Tombstone

PostgreSQL 始终是业务事实源，TanStack Query 只是 Workspace 内的短期客户端投影。Replace 和 reindex
Route Handler 共用 `document-version-command.ts`：按 library -> document -> source version 顺序加锁，并在
一个事务中完成旧任务取消、新 version/job 创建、desired pointer、library 状态和审计写入。
知识库计数刷新也在事务内先锁定 library 行，与生命周期写入使用相同锁顺序；Web 和 Worker 共用
统计规则，排除 deleting/deleted 文档，刷新不得覆盖知识库的删除状态。
空知识库与异步文档删除完成后的知识库统一保留 `deleted` tombstone；不直接物理删除仍被归档会话、
任务或审计关联的记录。产品列表隐藏已删除库，历史来源仍经过授权检查，物理回收由现有保留策略处理。

## 请求安全

### 服务端作用域与数据隔离

The authenticated server session or Service Key produces an authoritative scope:

```text
organization_id + workspace_id + principal_ids + group_ids
+ allowed library/document ids + active generation snapshot
```

Routes resolve this scope from PostgreSQL. Callers cannot supply or widen it.
Every Qdrant search composes mandatory organization, workspace, ACL, document,
and active-generation filters. Missing dimensions fail closed, and an empty
allow-list matches nothing. PostgreSQL currently relies on explicitly scoped
application queries, composite constraints, and separated runtime roles; it does
not install Row-Level Security policies. RLS remains an optional defense-in-depth
hardening item, not a claimed runtime guarantee.

### Ask 检查点授权

Ask 采用检查点式授权：进入请求、调用模型前、发出引用前和完成前强制复核，输出期间在下一个片段到达时
最多复用一秒的成功校验。浏览器重新验证 Session，公共 Ask 重新验证原 Service Key 与文库范围，再按 PG
当前 ACL 和文档存活状态检查使用过的证据。每份新证据首次校验时必须属于 active version，成功后仅在本次
请求内固定来源版本；正常发布新版、将旧版标为 superseded 不会中断已经校验过的回答。新请求与新的历史
上下文仍只接受当前 active version，不允许借此读取任意旧版、失败或已删除版本。身份范围或证据失效则停止后续输出；这不是零延迟撤权，
不能撤回已经发送给客户端或 Provider 的内容，也不是跨整个模型调用持有数据库锁。

临时检索链路的候选可见性与答案交付权限分别判定。淘汰候选失去权限时可省略链路详情，
但必须重新确认答案、会话和文库仍可访问；不能吞掉答案授权失败。持久化前和交付前复核，
候选预览也在交付前重新授权。JSON 失败不交付答案；SSE 发现撤权后停止输出并发出错误，不发送正常完成事件。
持久化期间发现撤权会写入历史边界，防止后续追问沿用未成功交付的轮次。

### 授权短期记忆、指代解析与多候选澄清

会话隔离不等于历史正文安全。可复用的历史问答必须带服务端记录的文库与完整来源依赖，并在注入模型前
重新授权；新回答继续携带所使用历史的传递依赖，避免短期记忆截断后丢失来源。缺少来源、来源超出预算、
跨文库或权限失效的历史不参与模型上下文；原始历史记录仍保留用于查看。历史引用读取权限与模型记忆复用
是两个独立检查，不能互相替代。

Ask 模型上下文最多使用最近三轮连续、完整、已授权的问答（合计 8,000 个 UTF-16 码元）。长回答在投影时
压缩至 1,200 个码元，保留摘要、章节、表头、结论及列表原编号/对象短摘要；列表最多保留 12 项，
省略项有压缩标记，不能把省略后的编号重新解释为完整候选集。Redis 与 PostgreSQL 保留完整正文和来源依赖。
归档中的检索计划采用字段白名单，只保存路由、执行路径、类型和过滤元数据；改写问题、补全问题与未知内容字段不进入计划归档。
权限或版本失效、来源不可信、未完成或超预算的轮次形成上下文边界，不跳过这些轮次去猜更早的对象。
无历史的悬空指代先要求补充对象。
首轮已带限定文档描述的问题可保留原问进入授权检索；描述本身不证明来源唯一或证据充分。
描述内部及其余问句仍有指代时不能豁免澄清，不能仅凭“这份”就拦截整条普通查询。
最近一次明确、自包含的问题也是话题边界，更早的不同对象不作为当前候选；后续省略或代词追问仍保留该锚点。
失败或取消的请求在已授权的临时会话/归档线程写入边界，下一次追问不能跳回失败前的对象；
归档省略失败轮次也不能恢复旧前缀。边界写入失败保留原请求错误并记录 `ask.history_boundary.persist_failed`，
不能在 Redis/PG 不可写时宣称边界已持久化。它不替代每次请求的来源授权。
指代解析器只选择历史中实际出现的对象名称，不写答案或检索过滤条件。唯一可定位时，检索、表格执行、证据判断与生成使用补全后的问题，
归档仍保留用户原句；无法定位时先澄清，不产生引用。独立问题保留短路径，历史陈述不能替代当前知识库证据。

多候选澄清在最后一轮服务端可信回答中保存原问题、候选与 5 分钟有效期；`B`、`第二个`、完整候选名等短回复
只从该候选集选择对象，再重新检索当前证据。无效选择不延长有效期，新话题或新会话不继承旧候选。
归档仅从最后一轮精确匹配的服务端记忆迁移该标记，读取时仍检查有效期与当前来源权限/版本；
过期、撤权、版本失效形成上下文边界，不能通过归档或旧文本恢复已失效的候选。
到期校验在复用时执行；即使候选在响应持久化前刚好到期，也保留失效标记而不是把其文字当作普通可信历史。
非末轮、重复匹配或已过期的澄清可归档查看，但不迁移可复用来源标记，保留上下文边界；
会话详情和继续会话响应都投影公开诊断字段，不返回内部候选、来源依赖或补全后的问题。
选定对象后按恢复的完整问题重新确定计算路径，表格求和、计数、排序仍走原有确定性表格执行器，
不会因用户只回复一个字母而变成模型自由计算。

临时会话归档时，从当前 organization / workspace / principal / session 的 Redis 记忆窗口中精确匹配问题和
回答，迁移服务端来源依赖到 PG；浏览器提交的引用或 debug 不能成为可信记忆标记。重复同文问答合并依赖，
不截断来源。记忆已过期、被窗口淘汰、被修改或无法验证的内容仍可归档查看，但不进入模型上下文；Redis
读取故障会让本次归档失败并允许重试，不伪装成成功迁移。切换知识库开启新会话并丢弃旧请求回调，旧归档不修改。

## 文档生命周期

```mermaid
flowchart LR
    Upload["Upload / replace / reindex"] --> Tx["DB transaction: document + version + DBOS job"]
    Tx --> Parse["ParserProvider -> DocumentIR / TableIR"]
    Parse --> Chunk["Policy-driven chunking"]
    Chunk --> Embed["Embedding + Qdrant staging"]
    Embed --> Validate{"Validate count, scope, ACL"}
    Validate -->|pass| Activate["Atomic active-version switch"]
    Validate -->|fail| Preserve["Keep previous generation active"]
    Activate --> Cleanup["Delayed generation cleanup"]
```

All new jobs use `execution_engine=dbos` and `workflow_id=job_id`. Migration 0020
refuses to retire the old runtime while a non-terminal Python-owned job exists;
terminal legacy rows remain historical. DBOS dispatch and reconciliation are
idempotent, and Qdrant staging points are invisible until activation.

原始文件名和 MIME 类型随 document version 保存。下载读取 active version 的对象及其元数据，
不混用新 desired version 的名称；重索引复用来源版本的文件身份。中文下载名使用编码后的
`filename*` 和 ASCII 回退名，浏览器优先采用服务端响应头。历史版本无法可靠回填来源元数据时，
原文件仍可按通用名称和二进制类型下载，但重索引需要重新上传，不能猜测解析类型。

同 generation 的写入重试还需匹配规范化记录清单 hash，并验证实际 Point ID 集合；单靠 Point 总数相同
不足以证明解析重跑结果一致。已推进可见状态的 generation 不得再次 staging。旧的未完成 staging 若没有
新清单信息会失败关闭，应创建新的替换或重索引任务，而不是改写旧 active 数据；正常升级仍应先排空任务。

## 解析与切分

### ParserProvider 与结构优先切分

`ParserProvider` is the stable boundary. LiteParse is local and default. MinerU can
run through a self-hosted endpoint or through the 302.AI upload/task/ZIP API; network
boundaries and data residency are owned by deployment endpoint configuration and
infrastructure egress policies ([ADR-0010](./adr/0010-deployment-owned-network-boundaries.md)).
Credentials exist only in the worker Secret, and unsupported provider names fail worker startup.

Parsing produces DocumentIR before chunking. The policy is structure-first:

1. preserve headings, page ranges, lists, code, figures and table boundaries;
2. use profile-specific recursive limits as a hard size guard;
3. use semantic splitting only for long narrative regions;
4. index chunk, section and table records with stable provenance;
5. keep TableIR headers, normalized units, row groups and contributing citations.

原生 Markdown 解析把带表头、分隔行且列数一致的管道表转换为 `TableIR`，保留标题路径与最近标题，
沿用 table 分块、行组及 `table_summary` 索引。转义管道保留为单元格内容；空表体、列数不齐或非法分隔行
保留为原文，围栏代码不参与表格识别。TXT 不启用该转换；既有 Markdown 需重索引才会生成新的表格结构。

### 条件式 Contextual Retrieval 与文档目录记录

条件式 Contextual Retrieval 默认关闭。Worker 可设置 `CONTEXTUAL_RETRIEVAL_ENABLED=true`，
或通过 `ChunkingOptions.contextualRetrieval` 显式开启；仅增强正文不少于 160 字符、且无标题路径或属于
OCR/降级解析的叙事块。`CONTEXTUAL_RETRIEVAL_MAX_CHUNKS` 默认及硬上限均为 40，
`CONTEXTUAL_RETRIEVAL_TIMEOUT_MS` 默认 1000、上限 5000 毫秒；Compose 高级配置与 Helm Worker 同步支持。
默认前缀只使用同文档标题、文件名、最近标题和页码；可注入 `Contextualizer` 实现有界的一句定位，
默认不调用外部 LLM。前缀最多 240 字符，单独存入 `contextual_prefix`，仅加入向量化（含云端原生 `sparse_v1` 稀疏输出）输入，
不进入引用正文、snippet、重排、去重或表格/图片/章节/文档记录。超时会发出取消信号；
异常或超时静默保留原文，并停止该文档的后续增强尝试，迟到结果不会修改索引。
此步骤不改变 ADR-0003 的分块边界或语义切分降级策略；同 generation 的清单一致性校验继续生效，
注入模型适配器需保证重试结果幂等。既有文档仅在重索引时生成上下文前缀，不原地改写 active generation。

知识库级可选开关「图表视觉索引」（`libraries.figure_caption_enabled`，默认关闭，随版本与任务载荷快照并参与
`requires_reindex` 判定）启用后，Worker 在 PDF 解析产出裁切图表资产且部署配置了 `VLM_MODEL` 时，使用部署级
`VLM_*` 环境变量（不访问 Web 侧 `app.organization_model_settings`，维持 `unorag_worker_login` 最小权限隔离）
为每个图表生成不超过 600 字符的检索摘要（提示词 `unorag.ingest.figure_caption@1.0.0`）。该摘要仅写入
`embed_text`（供 `dense` / `sparse_v1` 检索）与有界检索载荷字段 `figure_caption`（仅参与重排与词法打分，
不参与重叠去重，且永不进入 `InternalCitation.body`、`text`、`snippet` 或原文展示）。单文档默认上限 20 张
（`INGEST_FIGURE_CAPTION_MAX_FIGURES`）、并发 2（`INGEST_FIGURE_CAPTION_MAX_CONCURRENCY`）、单图超时 15 秒
（`INGEST_FIGURE_CAPTION_TIMEOUT_MS` / `VLM_TIMEOUT_MS`），单图失败/超限静默跳过，连续 3 次模型失败熔断剩余图表，
绝不导致文档入库失败；诊断计数（仅元数据）写入 `parser_report.metrics.figure_captioning`。

入库还生成一个 generation 绑定的 `document` 记录：正文保存有界的解析标题目录，向量只使用有界的文档
身份描述，不把整份长目录当普通 chunk 向量化。同一版本的 `parser_report.metrics.document_context`
保存原始文件名、首级标题、显式编号标签提取结果、标题层级和完整性标记。它属于检索内容，普通文档/任务
诊断必须移除该字段。解析不完整、层级未知或超过 256 个标题/12,000 个标题字符时，不声明目录完整。
这里的完整性仅指已保存的解析结构未被截断且 Provider 未标记缺页，不证明 OCR 或标题层级识别绝对正确；
扫描与复杂 PDF 仍需对应来源和布局的金标验收。

### 确定性表格执行边界

Small and medium tables remain RAG records with layered row groups and summaries.
Very large SQL-style execution is deliberately deferred; operational data should
usually be queried from its source database.

Successful structured table operations render their answer directly from the typed
execution result. They do not pass rows through an LLM for a second lossy rewrite.
Row previews are bounded and must disclose both the displayed and total row counts
when truncated; citations continue to point at every contributing row group.

## 检索与问答

### 混合检索与集合契约

Native Retrieve resolves scope, embeds the query, applies mandatory Qdrant filters,
optionally reranks results, and maps strict citations. Following [ADR-0009](./adr/0009-provider-sparse-and-ollama-bge.md):

- **Cloud default (DashScope native `qwen3.7-text-embedding`)**: collections configure named
  `dense` + provider-native neural `sparse_v1` (`modifier: "none"`), using one native
  `output_type: "dense&sparse"` request (`text_type: "document"` on ingest, `text_type: "query"` on search)
  and Qdrant Query API prefetch/RRF.
- **Private recommended mode (Ollama `bge-m3` or other dense-only OpenAI-compatible embeddings)**:
  collections configure named `dense` only (no `sparse_vectors` required) and retrieval executes
  authorized dense search cleanly (`usedHybrid: false`, `hybridFailed: false`).

Dense and sparse prefetches and the fused query each carry the complete mandatory filter; every returned hit
is rechecked for scope, ACL, active generation and lifecycle before use. RRF scores are kept
separate from original dense semantic scores; sparse-only evidence has no dense confidence.

集合启动与健康预检按当前 Embedding Provider 能力强制校验契约：支持原生稀疏（如 DashScope `qwen3.7-text-embedding`）时要求
`dense` + `sparse_v1 (modifier: "none")`，拒绝缺失 `sparse_v1`、遗留 `lexical_v1` 或误配 `modifier: "idf"` 的集合；
纯稠密 Provider（如 Ollama `bge-m3`）自动校验 `dense` 维度、距离与 13 项载荷索引。均不自动原地修改集合，
也不使用应用层内存 BM25 回退；瞬时服务端混合检索异常安全回落至同一授权范围内的 dense 候选。
迁移与私有化配置见 [ADR-0009](./adr/0009-provider-sparse-and-ollama-bge.md)。

### Ask 编排与文档身份定位

Native Ask uses LangGraph.js for orchestration:

```text
route -> plan -> clarify | retrieve -> table execute -> judge
      -> rewrite/retry | refuse | stream answer with citations
```

前置路由采用极薄跨语料规则（`thinPreRetrievalRoute`），负责中英双语 `compare`/`summary`/显式表格/追问识别、短领域标识符直通检索与寒暄/悬空指代快速澄清，并在灰区短词上预留可插拔、带超时与置信度门控的 Fail-Open `DecisionRouterPort`（默认关闭，按需通过 `ASK_GRAY_ZONE_ROUTER_ENABLED=true` 启用）；不含单客户领域硬编码词。首轮统一多模态召回（`chunk`/`section`/`table_summary`/`figure`）命中带 `table_id` 的证据且问题含查找或聚合/极值/筛选/计数意图时，按精确 `(doc_id, document_version_id, table_id)` 范围做一次授权表格探针并在本地干跑验证通过后才升级至确定性表格执行（含极值行实体描述），否则无损回滚至原正文链路。当 `judge@1.17.0` 判定 `action=retry` 并给出可选 `missing_query` 时，`retry` 节点以零额外 LLM 调用发起定向补查并与首轮授权证据及文档身份元数据去重合并（拦截同 `doc_id` 跨 generation 混排）；`missing_query` 不落库、不进入公开调试，仅持久化脱敏枚举 `route_reason`/`route_layer`/`evidence_dispatch`/`retry_strategy`。

指定文件名、已识别文号或可唯一匹配的业务阶段主题时，Ask 先从 PG 的**当前 active 版本**解析文档身份，
再收窄 Qdrant 的 document/generation 过滤。小库最多读取 501 行，授权文档不超过 500 份时返回完整目录；
超过时在同一授权集合内，按原问中的文件名、文号、引用标题或阶段主题执行 ILIKE/pg_trgm 检索与相似度排序，
最多返回 500 份候选。GIN 索引覆盖规范化文档名、版本原始文件名和解析标题；扩展由迁移身份安装，运行角色仅使用。
大库仍标记 `complete=false`；只有全部潜在身份匹配已取回且未截断时，才附带绑定原问题的 `completeForQuestion`，
供原有精确约束规则判断，不把相似度当作唯一性证明。重复名称仍需澄清，匿名目录、未知文号、超过 16 条线索
或匹配集合超限仍失败关闭；为避免 PG locale 与 JS 大小写折叠差异，大库完整性证明限于 NFKC 后的 ASCII/汉字线索，
其他文字保留候选但不据此猜测唯一来源。后续引用身份元数据按召回文档批量重新加载，不复用不完整的大库候选。
PG 查询同时执行组织、Workspace、文库、
删除状态、ACL 与投影一致性检查，不复用 editor/owner 的元数据管理权限绕过正文 ACL。
重写和重试保留原问中的来源约束；重复名称、冲突编号或未授权的指定文件不会静默改查其他文档。
文件名与文号分别解析，文件名内部的连字符不构成文号；问题中独立写出的文号仍须与指定文件一致。
中文查询动词与文件名连写时，先匹配原样文件名，未命中才尝试去掉已知动词前缀；加引号的文件名不拆前缀。
两种候选共用同一授权生效目录和唯一性检查，不按任意后缀或相似度选文档。
内容问答中的书名号优先匹配完整标题。无精确匹配时，仅允许省略显式版本前缀（可带产品名），且剩余标题
必须在授权生效目录中唯一匹配；不是模糊搜索，不用于精确目录枚举。

纯标题枚举使用完整解析目录的确定性执行，并核对 Qdrant 中同 generation 的完整文档记录，引用真实
Point；精确结构读取的 score 保持 `0`，不伪造向量相似度，也不降低普通证据门槛。内容解释、复合问题、
部分目录和缺少结构记录不能使用这条路径。单份表单的字段读取允许 OCR 正文证据；聚合、计数、排序、
筛选等仍要求结构化表格，不因表单解析扁平化而让模型代算。备份等运维清单的正文规则不因「清单」一词
被当成表格题，明确的行列或运算要求仍走表格路径。Judge 必须核对对象、条件和操作阶段，
不把相关性当充分性，也不自行追加用户未要求的回答精度。

Judge 与生成共享服务端的有界回答粒度提示：名称级要求、具体步骤或未指定；它只描述原问，不宣称
证据充分，也不能覆盖其他所问字段。问采用什么机制时，原文列出的机制与实施配置分别判断；
名称级回答不应擅自补充未提供的定义与细则，步骤级问题不能以
名称代替方法。该提示不是答案校验器；引用格式、来源约束和回归评分仍分别执行。

Ask 的语义门槛在候选去重和 Top-K 前生效，混合检索可补入同次、同授权范围的达标 Dense 候选；
不拿 RRF 分数当语义分，不用 Dense 高分覆盖重排的明确低分。精确表格与公共 Retrieve 不启用该 Ask 专用筛选。
在默认 `reranking: "auto"` 模式下，不仅请求入口会基于中英双语精确/对比信号开启首轮重排，`NativeAskRuntime` 也会在多轮改写与路由完成后，对 `compare`、多方面事实、派生计算及改写后的检索敏感查询启用首轮重排；当已配置且允许重排（未被部署级 `TS_RETRIEVAL_RERANK_ALLOWED=false` 或工作区 `reranking: "off"` 关断）且混合检索召回 `sparse-only`（`dense_score=null`）候选时，自动升级一次重排以将稀疏与稠密候选统一至 Cross-Encoder 分数尺度。
组织 Owner 可通过 `/api/organization/model-settings` 在线覆盖 Chat、Judge、Rerank 与 VLM 配置（`app.organization_model_settings`，仅授予 `unorag_web` 读写权限，`unorag_worker` 无访问权；API Key 经 AES-256-GCM 绑定组织与槽位 AAD 加密落库且永不回显；端点校验拦截云元数据地址与 URL 内嵌凭据）。当部署配置 `MODEL_SETTINGS_LOCKED=true` 时，运行时忽略数据库覆盖项并锁定为纯环境变量模式；Embedding 始终为部署级只读契约。
对比上下文先保留 Judge 选择的直接证据、Judge 可见的必要正文和冲突摘录，再分配补充来源预算。
所选必要证据超过数量或上下文预算时受控拒答，不能删除证据后继续沿用 `sufficient=true`。

### 证据裁决、受限拒答复核与冲突核验

当前实现把普通充分性裁决与冲突核验分开。对于已锁定同一份生效文档、仅询问检查/措施名称或指定接收地点的
事实题，普通 Judge 的拒答可触发一次独立证据复核。复核不重检索、不扩大权限；只有全部所问均被判定覆盖，
且摘录能逐字匹配同一生效版本的候选原文时，才恢复回答路径。缺项、显式要求细则或地址、无效摘录仍保持拒答。
摘录匹配校验来源，不替代模型的语义判断。复核仅记录结果和耗时，不额外留存摘录。

冲突核验只检查已判定可回答的证据，不会把拒答改成回答。核验仅用于 `fact` / `follow_up`，比较、汇总、表格和目录
路径保留既有裁决与证据契约，标记 `not_checked`，不冒充已验证一致。事实问题可回答时，再检查已选
文档范围内的全部召回候选，而非只检查已选片段；明确选中的多个文档以及提供共同文号的来源也可参与。无关文档中的“本项目”不被默认视为
同一对象。这个边界不等于全库、跨任意文档的实体归一或矛盾检测，也不保证 Top-K 外没有其他适用条款。

独立核验区分一致、问题已限定范围、材料明示优先级与未解决冲突。没有冲突时保持普通 Judge 的来源集合
不变；有冲突时只补入已校验的原文来源。冲突模型只返回请求内原文片段短 ID：服务端将同次授权候选的
可见正文按句子组成不超过 600 字符的连续片段，保持顺序和来源元数据，由模型选择、服务端还原原文。
模型不再负责抄写引文；未知/重复 ID 和超过六条均不接受，不做近似匹配，不扩展检索范围，公开引用与历史
归档仍使用原有来源 ID 和原文格式。无效结构继续遵循既有有界模型重试及逐次用量记录，不新增修复循环。

冲突必须有原文明示不一致的正面证据；触发日期未知、不同概念或尚未证明一致不构成冲突。
只有模型提出冲突时，先校验摘录来源/去重，再用一次独立 `conflict_review` 只复核这些原文是否明确不兼容。
复核默认使用同一 Judge Provider 的独立调用，不代表不同模型共识或人工核验。不扩展检索、权限或来源，
调用前再次授权，最多一次模型请求；未确认则保留普通充分性裁决和来源集合，
技术错误仍失败关闭。普通无冲突回答没有额外调用。耗时/次数/确认或否决结果进入原生 debug，
Token 兼容归入 `conflict` 用量；OTel 的 `structured_kind` 和独立 Prompt 版本可区分该子步骤。
结构化输出禁止非冲突分类携带冲突摘录；一个片段可能包含双方
规定，不能按 chunk 数量判断冲突。服务端校验来源、逐字匹配、去重与数量后，确定性展示原文、引用和
待核实提示，不让回答模型再次选择单一口径。无效摘录或模型故障失败关闭，不算有效拒答验收通过。

充分性裁决与冲突核验各自有界重试、超时、并发许可和调用前授权检查，并生成独立 metadata-only 模型 span。
原生诊断保留两段耗时/次数、合计已知 token 与核验范围；Provider 失败时记录失败阶段、次数与耗时，不伪造成功统计，
也不记录核验比较正文或额外摘录。默认每阶段最多 2 次、单次 15 秒、1024 输出 token，普通路径顺序执行的最坏模型尝试预算为
60 秒（命中受限拒答复核时最坏 75 秒）；这不含重检索、排队与生成，端到端验收 P95 门槛为 15 秒。
核验 schema 使用对象根节点以兼容 [OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs)；
分类与摘录关系仍由服务端校验，不假定所有兼容 Provider 都执行完整 JSON Schema 约束。

默认启用选择性冲突核验（`ASK_CONFLICT_CHECK_MODE=selective`）：对所有涉及规则、日期、门槛、数值、权限、比较或跨文档候选的事实/追问继续执行完整冲突核验；仅当全部候选来自同一文档且命中低风险主题问答（无规则/数值/比较词）时跳过第二段串行调用（结果记为 `not_checked`），如需对所有单文档主题问句也无条件核验可显式配置 `ASK_CONFLICT_CHECK_MODE=always`。图表裁剪读取和可选 VLM 均重新检查工作区、文档 ACL、
active version 和 generation。归档保留原引用文本，不承诺已替换版本的裁剪图片持续可读。

旧 active generation 不会被原地补写，已有文档须通过正常重索引生成新结构元数据；升级前排空旧任务，
同 generation 写入清单不一致仍失败关闭。文档编号与完整目录能力遵循以下边界：已识别文号是正向来源约束，
未召回文档或无关文档 partial 不阻断明确匹配，重号视为歧义；编号未知且元数据不完整时不降级为宽泛检索；
完整标题枚举与精确目录路径均保留调用方文档、版本、表格与记录类型限制。当前发布验收状态见 [当前发布报告](./evidence/README.md#当前证据)。

Vercel AI SDK provides model calls, structured output and streaming. LangChain core
types are used only where they remove adapter friction. LlamaIndex is not a second
runtime; it may later appear behind a retrieval or parser tool boundary.

### 引用守卫、比较上限与并发/缓存边界

模型生成上下文使用 `[source:N]` 作为内部来源标记，系统消息提供本次完整允许清单，避免与条款号、
页码或表格行号共用裸数字语法。流式守卫只在标记完整且属于本次允许集合时转换为公开的 `[N]`；未知
来源不会自动映射，列表、范围、残缺与超长标记仍被拒绝。目录与表格的确定性回答继续使用公开格式。
失败账本、结构化日志和运行中心只记录分类与允许来源数，不保存模型原始错误标记或正文。

比较类 Ask 在 Judge 前仅合并可证明重复的正文候选：已召回的章节必须与片段同授权范围、文档、版本和
generation，索引血缘及章节一致，且 Judge 可见的章节原文完整包含该片段。保留较完整的真实章节引用；
不合并表格、图像或仅相似的证据。在证据充分时保留全部剩余候选（最多 6 条、14,400 个正文字符），
超预算拒答，不静默截掉比较对象。
对同一生效文档中明确指定两个比较对象、问实际发生概率能否严格排序的题，若从同组章节逐一识别到
合法且重叠的百分比区间，则直接拒绝断言唯一最高，并报告两个区间。未读到区间、范围不明确及上限比较不走此规则。
普通 Ask 可在原 Top-K 内保留一条达到原门槛、与已选正文同文档版本且有结构来源关系的 figure；
仅使用已授权候选，不额外召回、不改变公共 Retrieve 默认顺序，也不等同于 ChartIR 数值理解。
补充图片仅在问题明确涉及图像、图注或图表时从已选证据补入，不因血缘关联自动成为普通事实题的正式引用；
Judge 直接选中的图片仍可作为证据，表格血缘、授权、引用编号与传输契约不变。

Embedding/Rerank 的 HTTP 重试保留总 deadline 和次数预算，401 等凭证错误不重试；429/503 可遵守
Retry-After，等待超出本次预算/上限时返回可重试错误，不提前再次请求。deadline 覆盖响应头与 JSON body
消费，调用方取消不转为重排降级。默认退避加入随机抖动。Ask AI 使用进程内 FIFO 门；配置 Redis 且未
禁用 `LLM_REDIS_GATE_ENABLED` 时，再用租约限制跨 Web 并发。Redis 故障默认回退本地门，
`LLM_REDIS_GATE_FAIL_CLOSED=true` 才拒绝降级。这不是跨 Web/Worker 的 Provider RPM/TPM 配额管理。

检索结果缓存是进程内短 TTL LRU（默认 30 秒、256 项），不是 Redis 共享缓存。键绑定当前授权主体、组、
文库、文档限制、active generation、问题与检索参数；缓存不能跳过当次权限解析。配置 `RETRIEVAL_CACHE_TTL_MS=0`
禁用。替换或撤权改变范围后不能复用旧键；命中也不替代证据裁决与最终来源校验。

Ask 反馈保存赞/踩、结构化原因与处理状态，通过原请求关联诊断。运行中心可标记处理、导出黄金集骨架；
导出不自动填入敏感问题/答案，更不能把用户意见当成事实真值。维护者须获得数据授权、核对来源并补全
问题和预期，再将版本化样本交给评测流程。

## 可观测性边界

每次 Ask 使用独立的模型用量收集器，由模型适配器按调用/尝试记录安全元数据，HTTP 层将同一快照写入
响应调试信息、会话归档及 `app.ask_runs.model_usage`。没有独立计费服务或新增观测运行依赖。
所有缺失的 Token 保持未知，汇总从调用明细重新计算；取消时未完成的调用保留未知用量，不误报为零。
历史 NULL 与确定性路径未使用 LLM 是不同状态。详情按既有 Workspace 权限读取，内容采集边界不变。

可观测性分为三层，彼此共享上下文但不互相构成运行依赖：

| 层级 | 默认状态 | 责任 |
|---|---|---|
| 原生诊断 | 默认启用 | 运行中心、Ask/Job 阶段账本、审计、持久告警、Pino JSON 和低基数 `/metrics` |
| Ops Stack | 可选 | Collector、Prometheus、Grafana、Loki、Tempo 与 Alertmanager |
| AI 工程 | 可选 | 通过 Collector 向 Langfuse 输出 metadata-only AI Trace 和确定性评测分数 |

`request_id` 是对外稳定的业务关联号；公共 API 的 `trace_id` 是它的兼容别名，不是 W3C Trace ID。
`otel_trace_id` 只覆盖一次同步执行。DBOS 任务通过稳定的 `job_id` / `workflow_id` 关联，每次执行尝试使用
独立 Trace，不能构造跨越排队、重试和恢复周期的超长父子 Trace。

原生诊断表和外部观测默认不保存问题、回答、Prompt、引用正文、检索块、认证头或凭据。高基数的组织、
Workspace、文档和请求标识只进入受控日志或 Trace attribute，不作为 Prometheus label。任何 Collector、
Grafana、Tempo、Loki 或 Langfuse 故障都必须 fail-soft，不得改变 Ask、检索、入库和生命周期结果。
具体启用、保留、告警和排障见 [OPERATIONS.md](./OPERATIONS.md)。

质量评测在运行时外分层：确定性黄金集与安全/生命周期/延迟门禁继续负责发布，Ragas 作为可选离线
Python 工具补充语义诊断。只有隔离验收环境显式开启敏感采集时，才保存最后一轮基础检索候选和独立的
实际生成上下文；它们不进入公共响应、运行中心或默认 Langfuse 出口。评分需要另行确认评委的数据出域
权限，未校准语义分数不作为发布放行依据，见 [EVALUATION.md](./EVALUATION.md)。

## 部署模型

The release contains four Node images:

| Image | Purpose |
|---|---|
| `web` | Next.js product edge |
| `migrator` | forward-only Drizzle migration |
| `ops` | bootstrap, inspection and backfill commands |
| `worker` | DBOS executor and control loop |

Compose is the reference single-node private deployment. Helm is the Kubernetes
starter. Model, parser, database and registry credentials are customer-supplied.
安装、升级和恢复见 [DEPLOYMENT.md](./DEPLOYMENT.md)，生产门禁见 [RELEASE.md](./RELEASE.md)。
