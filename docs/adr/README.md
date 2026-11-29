# 架构决策索引

ADR 解释长期取舍，不是操作手册。当前实现先读 [系统架构](../ARCHITECTURE.md)，能力与限制先读 [当前状态](../STATUS.md)。

## 当前决策

| 决策 | 适用范围 | 当前状态与补充 |
|---|---|---|
| [0002 MinerU complex PDF](./0002-mineru-complex-pdf.md) | MinerU 解析器适配、表格合并与标题路径；应用层出域门禁已由 [ADR-0010](./0010-deployment-owned-network-boundaries.md) 替代 | 已实现；含 `2026-11-12` 预算修正、`2026-11-23` 补充与 `2026-11-29` 清理注记 |
| [0003 Policy-driven chunking](./0003-policy-driven-chunking.md) | 结构优先、递归上限、受控语义切分与表格 profile | 已采纳；`v2` Token 预算与启发式自动选档已落地 |
| [0005 TypeScript core runtime](./0005-typescript-core-runtime.md) | 运行时所有权、DBOS 与数据边界；迁移步骤与调研属于已完成的历史 | 已实施；顶部校准注记已同步至 ADR-0009 / ADR-0010 |
| [0007 Fully open-source product](./0007-fully-open-source-product-and-services.md) | 单一完整开源产品，无商业功能墙 | 已公开发布；含 `2026-11-23` 分层发版门禁注记 |
| [0009 Provider-native neural sparse + Ollama bge-m3](./0009-provider-sparse-and-ollama-bge.md) | 移除手写 `lexical_v1`；云端默认 DashScope 原生 `qwen3.7-text-embedding`（`dense&sparse` → `sparse_v1` `modifier: "none"`）+ `qwen3.8-flash`（`enable_thinking: false`）+ `qwen3.7-text-rerank`；私有化推荐 Ollama + `bge-m3` 纯 Dense 模式 | 已采纳（替代 ADR-0008） |
| [0010 Deployment-owned network boundaries](./0010-deployment-owned-network-boundaries.md) | 网络隔离与数据驻留归部署/基础设施层；移除应用内 `EXTERNAL_PARSER_ALLOWED` 与 `parse_preference=local_only` 出域门禁，明确 Ask/入库 VLM 边界 | 已采纳（替代 ADR-0002 出域门禁条款） |

## 架构红线 vs 可演进边界

| 类别 | 具体约束 | 演进态度 |
|---|---|---|
| **不可松动的红线** | 双层权限隔离（Qdrant 前置 Mandatory Filter + `assertAuthorizedHits` 二次熔断）、Staging/Active 原子切换、模型与解析器凭据最小权限隔离（含角色隔离、SSRF 防护与密钥-端点绑定）、持久化观测 `metadata-only`、Apache-2.0 无商业功能墙 | 任何新功能不得削弱 |
| **可按评测与体验演进** | 分块从纯字符转向 Token 估算与文档级启发式选档、`hybrid_enabled` 默认值、管理员级模型/告警调优上移 UI、客户端能力探针校验、Trace 内存态本人检索透视、知识库可选图表视觉索引、分层发版门禁 | 经黄金集/契约测试验证后按小版本演进 |

当前仓库保持单根 TypeScript package。只有真实独立构建边界或多个消费者出现时才提取 package，
没有已排期的 monorepo 迁移；数据库迁移始终只有一个所有者。

## 历史决策

已替代正文退出当前目录，固定在清理前提交中；不删除 Git 历史，不把历史命令当作现行指引。

| 决策原文 | 被什么替代 |
|---|---|
| [0001 OCR / VLM adapters](https://github.com/codexlin/UnoRAG/blob/6918b7596f77974cc036c15a3f3140aa89a95aef/docs/adr/0001-ocr-vlm-adapters.md) | ADR-0002/0005 的 ParserProvider |
| [0004 Next.js + Python data plane](https://github.com/codexlin/UnoRAG/blob/6918b7596f77974cc036c15a3f3140aa89a95aef/docs/adr/0004-nextjs-control-plane.md) | ADR-0005 的 TS-only 运行时 |
| [0006 Private product monorepo](https://github.com/codexlin/UnoRAG/blob/6918b7596f77974cc036c15a3f3140aa89a95aef/docs/adr/0006-private-product-monorepo.md) | ADR-0007 的完整开源方向；不是待实施路线图 |
| [0008 Qdrant server-side Sparse + RRF](https://github.com/codexlin/UnoRAG/blob/d21c91c/docs/adr/0008-qdrant-server-side-sparse-rrf.md) | [ADR-0009](./0009-provider-sparse-and-ollama-bge.md) 的 Provider 原生神经稀疏（`sparse_v1`）与 Ollama `bge-m3` 纯 Dense 模式 |

## 维护规则

- 只有影响长期架构取舍的新决策才新增 ADR；普通重构更新开发指南，不另建蓝图。
- 不重写已发布正文；允许增加状态和后继链接。决策完全失效后，在本索引保留固定提交链接。
- 当前事实和历史设计有冲突时，以代码及现行指南为准，并明确标注 ADR 的适用范围。
