# MemLoom 自治治理宪法（8 条铁律）

本文档定义 MemLoom 本地知识库与 AI Agent 长期记忆系统的 **8 条自治治理铁律（Autonomous Governance Constitution）**。所有自动提炼、入库审阅、离线 `dream` 整合、跨场景召回、生命周期瘦身与安全熔断机制，均以本宪法为唯一判准。

> 本文档为纯文本规范，不包含 Mermaid 图表；所有核心字段与策略均与 MemLoom 运行时代码（`src/types.ts`、`src/vault/`、`src/dream/`）一一对应。

---

## 总则

MemLoom 的核心目标不是“尽可能多地存东西”，而是**让 30 天后的全新会话以最低 Token 成本命中真正可复用、无投毒、低噪音、不自相矛盾的长期记忆**。

- **Markdown 为唯一事实来源（Source of Truth）**：`<vault>/memories/`、`inbox/`、`sources/`、`MEMORY.md`、`wiki/` 是永久可读资产；SQLite（`.memloom/index.sqlite`）仅是可随时重建的检索引擎。
- **宁缺毋滥，只归档不硬删**：宁可暂存 `inbox` 或直接拒收低价值碎片，也不让垃圾污染长期索引；淘汰记忆一律转为 `archived` 或 `superseded`，保留审计与回滚能力。

---

## 铁律 ①：入库准入与一票否决

### 1.1 五类一票否决（命中任意一条即拒收，不进入 `active`）

1. **一次性过程 / 测试播报 / 临时 TODO**：某次构建日志、临时测试通过截图、会话内待办清单、当次调试步骤流水账。
2. **可秒查信息与损坏残片**：直接从仓库几秒就能查到的代码行号、PR diff、临时文件路径（`/tmp/...`）以及包含 `<truncated N bytes>` 等截断标记的残片。
3. **通用常识与正确废话**：教科书级定义、无项目上下文的工程鸡汤（例如“要写好单元测试”“注意代码可读性”）。
4. **寒暄与子代理提示词碎片**：问候语、确认词（“好的”“收到”“继续”）、拆解给子代理的临时指令或系统提示词回显。
5. **无增量重复**：已有 `active` 记忆完整覆盖其结论、条件与关键锚点（`anchors`），既无新边界也无新根因或新验证。

### 1.2 四类高价值准入（符合以下类别方可沉淀）

1. **隐性踩坑根因**：必须具备 **触发条件 + 真实根因 + 已验证解法**（推荐 `type: "postmortem"` 或 `lesson`）。
2. **长期偏好与红线**：用户明确表达的编码风格、工作流约束、安全禁令（推荐 `type: "preference"` 或 `rule`）。
3. **带取舍理由的架构决策**：不只记录“选了 A”，还记录“为什么放弃 B”以及适用前提（推荐 `type: "decision"`）。
4. **高频易忘环境事实**：集群拓扑、非默认端口、特殊环境变量、关键配置键、工具链陷阱（推荐 `type: "fact"`）。

### 1.3 终极判尺

> **30 天后开一个全新会话，不知道这条记忆，会不会再次踩同一个坑，或者白白排查 10 分钟以上？**
> - 会 → 准入。
> - 不会 → 丢弃或留作临时 `working` 记忆（到期自动归档）。

---

## 铁律 ②：信任分层与防投毒

1. **可疑注入零容忍**：命中 `prompt-injection-suspect` 或标记为 `trustLevel: "untrusted"` 的候选**严禁自动入库**为 `active`，必须拦截进 `inbox` 并附带 `needsReview: true`，等待人工审阅或丢弃。
2. **自动提炼默认降权**：所有自动采集、会话蒸馏、批量审批（`batch: true`）产生的记忆，默认一律赋予 `trustLevel: "auto"`，不得凭空铸造 `verified` 权威。
3. **权限单向保护**：`trustLevel: "auto"` 的记忆**严禁自动推翻、覆盖或合并重写**任何 `verified`、`pinned: true` 或 `rule` 类型的记忆；若检测到疑似矛盾，必须按铁律 ④ 和铁律 ⑤ 走人工出口。

---

## 铁律 ③：适度抽象与层级防冲突

### 3.1 三层结构

每条跨项目可复用的经验或规则应遵循三层结构：

1. **抽象标题**：剥离一次性项目名、具体文件名或临时 PR 号，突出可检索的问题本质或规范核心。
2. **显式适用边界**：清楚写明该结论成立的前提（环境、版本、工具链、语言或业务场景），防止跨域误用。
3. **原样保留锚点与 1 行溯源**：硬技术锚点（`anchors`，如精确报错串、命令、配置键、版本前提）必须原样保留，正文底部最多保留 1 行案例溯源用于回查。

### 3.2 层级隔离与升格规则

- **`global` 默认层 vs `project:<slug>` 特例层**：跨项目通用规范归入 `global`；仓库强耦合约定归入 `project:<slug>`，二者构成合法的“特例覆写继承”，不视为冲突。
- **混杂拆条**：若同一条记录既包含通用原则又混入某仓库专属硬编码细节，应拆分为 `global` 通用条与 `project:<slug>` 特例条。
- **升格先查重再养厚**：将 `project:<slug>` 升格（promote）至 `global` 之前，必须先对 `global` 作用域执行查重；若已有同主题条目，优先通过 `merge` 补充边界与锚点，避免 `global` 膨胀出近义碎片。
- **反过度抽象**：抽象不得丢失可执行的版本条件、命令参数或故障特征；宁可保留具体条件，也不要抽成无法落地的空洞原则。

### 3.3 不可变正文屏障

对于 `postmortem`、`verbatim: true` 以及 `pinned: true` 记忆：

- 自动整合**禁止改写或破坏性合并其正文**，也不做相对日期替换。
- 允许且仅允许非破坏性地补充抽象 `summary` 与 5–8 个中英双语 `keywords`，提升跨语言召回率。

---

## 铁律 ④：真 / 假冲突四步甄别

当两条 `active` 记忆（`rule` / `decision` / `preference` / `postmortem` / `lesson` / `fact`）出现语义相近或极性相反时，按以下四步依次甄别：

1. **第一步：作用域 / 前提不同 → 假冲突**
   - 例如 `project:<slug>` vs `global` 属于合法继承，或两条规则适用不同版本/环境/前提。
   - 处置：保持并存，不报冲突，补充各自适用边界即可。
2. **第二步：同前提明确演进 / 迁移 / 修复 → `supersede`**
   - 存在清晰的替代、迁移、升级或弃用关系（例如从方案 A 迁移到方案 B）。
   - 处置：保留新结论为主，旧条目执行 `supersede`（维护 `supersedes` / `supersededBy` 与 `validTo` / `validFrom`）。
3. **第三步：表述差异 / 细节补充 / 临时 vs 长期 → `merge` 或归档临时项**
   - 互补规则（虽一正一反但作用于不同子对象或缺少强共享主题/锚点）不判为冲突。
   - 同主题不同侧面的细节补充 → `merge`；临时 `working` 项与永久 `rule` / `preference` / `postmortem` 并存时 → 长期规范压制并归档临时项，绝不上报人工冲突。
4. **第四步：升级真冲突（仅当全部满足以下条件）**
   - **同作用域（same `scope`）**
   - **同前提（same precondition / strong shared topic, entity, or `anchors`）**
   - **直接互斥（direct polarity clash）**
   - **无法演进裁决（双高权对撞，或 `auto` 企图推翻 `verified` / `pinned` / `rule`）**
   - 处置：非破坏性标记 `needsReview: true`、`reviewKind: "conflict"` 与 `reviewReason: "conflict-with:<id>"`，绝不静默改写或自动合并。

---

## 铁律 ⑤：唯一人工出口与防复问

### 5.1 审阅分类（`reviewKind`）

所有进入人工审阅队列的条目必须携带结构化分类，严禁将普通脏数据与真冲突混为一谈：

| `reviewKind` | 含义 | 典型来源 |
| :--- | :--- | :--- |
| `conflict` | 经铁律 ④ 确认的疑似真冲突 | 双高权互斥决策、`auto` 冲撞 `verified`/`rule` |
| `hygiene` | 格式或质量卫生问题 | 死链 `file:///`、`<truncated N bytes>` 残片、postmortem 缺项 |
| `scope` | 作用域归属待确认 | 疑似可升格 `global` 或应下沉 `project:<slug>` |
| `general` | 其他人工待定项 | 用户主动 `flag-review`、90 天零命中复评 |

### 5.2 “3 秒拍板”卡片格式

向用户展示待裁决冲突时，必须遵循简洁的 3 秒可读格式：

1. **1 句话分歧**：直指 A 与 B 在什么前提下结论互斥。
2. **出处与时间**：列出两边的 `id`、`scope`、`trustLevel`、`validFrom` / `updatedAt` 与来源。
3. **推荐选项**：给出明确默认建议（保留新替代旧 / 合并补边界 / 标记共存 / 归档其一）。

### 5.3 防复问机制（`resolvedConflictWith`）

一旦人工裁决两条记忆“在各自边界下合法共存”，系统必须将对方 ID 写入 `resolvedConflictWith`（双向或单向记录均可生效，运行时自动双向检查）。后续任何 `dream` 运行检测到 `a.resolvedConflictWith.includes(b.id)` 或 `b.resolvedConflictWith.includes(a.id)` 时，立即静默跳过冲突告警，**永不重复打扰用户**。

---

## 铁律 ⑥：跨场景召回与防噪音

1. **三区召回（Tri-zone Recall）**：按相关性分数划分为 **Hit（高置信注入） / Grey（谨慎降级为摘要或指针） / Abstain（直接静默跳过）**，避免低质量命中挤占上下文。
2. **严格预算控制**：单轮自动预取（`prefetch`）默认严格控制在 **`<= 350` tokens** 目标预算（治理硬上限 `<= 1500` tokens），优先通过 `snippet -> summary -> pointer` 优雅降级保住关键锚点。
3. **寒暄跳过**：纯问候、确认词、无语义短句直接跳过检索与注入，实现零噪音与零浪费。
4. **双语意图触发词**：高价值记忆维护 **5–8 个中英双语意图 `keywords`**，保证中文提问也能稳定命中英文标题或术语记忆（无需强依赖重型向量服务）。
5. **项目 `scope` 硬隔离**：在线预取默认仅允许 `global` + 当前项目 `project:<slug>`，严禁将兄弟项目私有记忆泄漏到当前会话。

---

## 铁律 ⑦：老化瘦身与碎片聚合

| 类别 / 状态 | 老化策略 |
| :--- | :--- |
| `pinned: true`、`rule`、`preference`、`postmortem` | **永久免疫**时间衰减与自动 TTL 归档，仅支持显式 `supersede` 或人工归档 |
| `working`（临时上下文） | 默认 **14 天** TTL 到期自动归档（`pinned: true` 除外） |
| `inbox`（待审候选） | 每次深度整理周期由 Gemini/整理代理**自动清零**（准入 / 合并 / 丢弃归档）；未处理项按默认 TTL（21 天）自动老化归档 |
| `decision`、`lesson`、`fact` | **90 天零命中**（`accessCount === 0` 且无 `lastAccessedAt`）自动进入 `semanticQueue` 复评队列（`kind: "needs_review"`，`reason: "stale-zero-hit-90d"`） |

- **碎片聚合上限**：同一主题下碎片超过 **6–8 条** 时，应触发聚合成结构化专题页或合并为少量高密度条目。
- **L1 索引硬预算**：`<vault>/MEMORY.md` 严守 **`<= 200` 行 / `<= 4.5 KB`（4608 bytes）**，确保会话启动注入永远轻量可控。

---

## 铁律 ⑧：自治安全与防抽风熔断

1. **只归档不硬删**：自治流程严格**禁用 `memory_delete`**，所有淘汰、合并源、过期项一律转为 `status: "archived"` 或 `status: "superseded"`。
2. **单次预算硬上限**：Stage 2 Agent/LLM 自治整理单次最多处理 **`<= 25` 条**语义候选、估算消耗 **`<= 30,000` tokens**，并受滚动 7 天运行次数上限（默认 `maxRunsPerWeek: 1`）与失败指数退避（1h → 6h → 24h → 熔断）约束。
3. **校验失败自动回滚 + 一键撤销**：每次非 `dryRun` 的 `dream` 运行前创建预快照；运行后执行 Frontmatter schema、`MEMORY.md` 行数/字节预算与悬空 `supersedes` 引用校验，一旦失败立即自动恢复快照；成功运行写入完整审计日志（`dream-runs/`），支持一键撤销。
4. **敏感凭据脱敏**：入库前强制剥离 `<private>...</private>` 块，并自动脱敏常见 API Key、Token、Bearer JWT 与私钥内容。
5. **联合触发门禁**：Stage 2 自动整理门禁采用 `semanticQueueCount + inboxCount >= minSemanticItems` 联合判断，确保即使语义队列为空但积压了足够多待清零的 `inbox` 候选，也能按预算唤醒整理，同时仍受零 Token 开关（`MEMLOOM_ZERO_TOKEN_MODE=1`）、冷却期与熔断器约束。
6. **`sidecar.json` 权限矩阵**：

| 运行表面 / 角色 | 读记忆 / 检索 | 写 `inbox` / `active` | 更新元数据 / 归档 | 硬删 `memory_delete` | 修改 `verified`/`pinned`/`rule` 正文 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| 在线自动预取（Prefetch） | 允许（仅 `verified` + 同 `scope`） | 禁止 | 禁止 | 禁止 | 禁止 |
| Stage 1 规则整理（0-Token） | 允许 | 仅写索引/Wiki | 仅日期/TTL/审阅标记 | 禁止 | 禁止 |
| Stage 2 自治代理（Gemini/LLM） | 允许 | 仅按白名单与预算 | 允许（`supersede`/`merge`/`archive`） | **禁止** | **禁止**（只允许 `summary`/`keywords`/`reviewKind`） |
| 人工审阅（CLI / Web UI / App） | 允许 | 允许 | 允许 | 显式确认后允许 | 允许 |

---

## 与运行时机制的对应关系

- **类型与字段**：`src/types.ts`（`MEMORY_REVIEW_KINDS`、`MemoryReviewKind`、`reviewKind`、`resolvedConflictWith`）
- **Frontmatter 校验与持久化**：`src/vault/markdown.ts`、`src/vault/vault.ts`
- **四步冲突甄别与防复问**：`src/dream/consolidator/conflict.ts`
- **跨批次去重与均衡优先级队列**：`src/dream/consolidator/dedup.ts`、`src/dream/consolidator.ts`
- **Stage 2 联合门禁与防抽风熔断**：`src/dream/state.ts`
