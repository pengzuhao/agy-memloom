# MemLoom

**本地优先（Local-First）的个人知识库与 AI Agent 长期记忆引擎。**

以纯 Markdown 文件作为永久事实来源，内置零 Docker 的 SQLite FTS5 + 向量混合检索、双时间轴历史回溯（`asOf`）、三层渐进式披露、防投毒（MINJA）异步预取、离线 Dream 整合与 Karpathy Wiki 编译，以及长会话观测记忆（Observational Memory）中间件。

[English](./README.md) | 简体中文

[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933.svg?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![MCP Compatible](https://img.shields.io/badge/MCP-Stdio%20%2B%20App-0EA5E9.svg?style=flat-square)](docs/architecture.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](LICENSE)

[系统架构](./docs/architecture.md) · [8 条自治治理宪法](./docs/governance-constitution.md) · [Antigravity / Cursor / Claude Code 配置](./plugins/antigravity/README.md) · [参与贡献](./CONTRIBUTING.md) · [安全策略](./SECURITY.md)

---

## 核心特性（v2）

1. **Markdown 即事实来源（Source of Truth）**：每条记忆都是带有 YAML Frontmatter 的可读 `.md` 文件（`memories/`、`inbox/`、`sources/`、`MEMORY.md`、`wiki/`），随时可用 Git 同步或在 Obsidian 中编辑。
2. **零 Docker 混合检索 + 双时间轴 `asOf` 回溯**：SQLite FTS5（中英文与精确代码/错误码友好分词）+ 向量 RRF 融合排序 + 时间衰减 + 项目 Scope 加权，并支持 `validFrom` / `validTo` / `recordedAt` 与 `asOf` 时间点回溯查询；删除 `.memloom/index.sqlite` 后可随时用 `memloom reindex` 全量重建。
3. **三层渐进式披露 + MINJA 防投毒异步预取**：遵循 `memory_index`（L1 轻量目录）-> `memory_search`（L2 混合检索）-> `memory_get`（L3 完整正文）大幅节省上下文 Token；`memloom prefetch` 支持按 `sessionId` 去重、Token 预算控制，并严格拦截 `inbox` / `untrusted` / `superseded` 记忆进入自动注入。
4. **离线 Dream 整合与 Karpathy Wiki（`memloom dream`）**：四阶段整合（Orient -> Gather Signal -> Consolidate -> Prune/Index + Wiki），幂等将中英文相对时间（昨天/上周/yesterday）锚定为绝对日期，识别重复与冲突，严格生成 `<=200` 行的 `MEMORY.md` 并编译 `<vault>/wiki/<scope>.md` 主题知识页。
5. **观测记忆中间件（`memloom observe`）**：借鉴 Mastra 的 `Observer` + `Reflector` 架构，将长对话与超大工具输出压缩为只追加（Append-Only）、对 Prompt Cache 友好的结构化观测记录，同时完整保留最新对话轮次。
6. **隐私优先与轻量 Connector SDK**：100% 本地运行，采集前自动脱敏常见密钥/Token，不到 100 行代码即可接入新的外部数据源。

---

## 系统架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/memloom-architecture.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/architecture/memloom-architecture.light.png">
  <img alt="MemLoom 系统架构图" src="docs/architecture/memloom-architecture.light.png" width="100%">
</picture>

> 可在浏览器中打开交互式架构图 [`docs/architecture/memloom-architecture.html`](docs/architecture/memloom-architecture.html)（矢量版本：[浅色 SVG](docs/architecture/memloom-architecture.light.svg) · [深色 SVG](docs/architecture/memloom-architecture.dark.svg)）。完整设计说明见 [`docs/architecture.md`](docs/architecture.md)。

**一眼看懂：**
- **三大入口统一收口**：CLI（`memloom`）、MCP Stdio + 内置 UI 面板（`54` Tools：`16 memory_*` + `1 open_memloom` + `37 app_*` / `6` Resources）与本地 Web UI（`127.0.0.1:4317`）统一调用 `MemLoomEngine`（`src/service.ts`）。
- **四大纯本地子系统**：多源采集与密钥脱敏、FTS5+向量混合检索与 MINJA 安全预取、离线 Dream 与 Wiki 编译、长会话观测记忆（`Observer` + `Reflector`）。
- **Markdown 为唯一事实来源**：`<vault>/memories/`、`inbox/`、`MEMORY.md` 永久可读；`.memloom/index.sqlite`（优先使用 `better-sqlite3`，缺失时零编译回退 `node-sqlite3-wasm`）随时可用 `memloom reindex` 全量重建。

---

## 核心工作流

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/memloom-workflow.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/architecture/memloom-workflow.light.png">
  <img alt="MemLoom 核心工作流" src="docs/architecture/memloom-workflow.light.png" width="100%">
</picture>

> 可在浏览器中打开交互式流程图 [`docs/architecture/memloom-workflow.html`](docs/architecture/memloom-workflow.html)（[浅色 SVG](docs/architecture/memloom-workflow.light.svg) · [深色 SVG](docs/architecture/memloom-workflow.dark.svg)）。

1. **增量采集与脱敏**：连接器从本地文档、Agent 会话、PDF 或经 SSRF 校验的网页增量拉取内容，自动脱敏密钥并打上信任标记（`verified` / `auto` / `untrusted`）。
2. **收件箱审阅与原子落盘**：自动提炼的候选先暂存 `inbox/` 待人工确认；确认或主动保存的记忆以原子写入落盘 `<vault>/memories/*.md`，同时记录双时间轴（`validFrom` / `validTo`）。
3. **混合索引实时同步**：每次落盘即时同步至本地 SQLite（优先 `better-sqlite3`、`node-sqlite3-wasm` 零编译回退，FTS5 全文 + 向量 Embedding）。
4. **三层召回与 MINJA 门禁**：Agent 按 L1 目录 → L2 混合检索/时间回溯 → L3 正文逐层加载；异步预取严格拦截 `inbox` / `untrusted` / `superseded`，防止上下文投毒。
5. **离线 Dream 与 Wiki 编译**：`memloom dream` 规范化相对日期、标记重复与冲突、重建 `<=200` 行 `MEMORY.md` 并编译 `<vault>/wiki/<scope>.md`。

---

## 快速开始

### 环境要求

- Node.js 20+（无需 Docker、无需 Python、无需本地 C++ 编译环境）

### 安装与构建

```bash
git clone https://github.com/memloom/memloom.git
cd memloom
npm install
npm run build
npm link
```

### 常用工作流

```bash
# 初始化 ~/.memloom/vault（或通过 --dir / MEMLOOM_VAULT 指定路径）
memloom init

# 记录一条架构决策或排障经验
memloom add "采用 node-sqlite3-wasm 实现零编译 FTS5 检索" \
  --type decision \
  --scope project:memloom \
  --tags sqlite,fts5,architecture \
  --content "避免不同 Node 版本下原生插件 ABI 编译失败，实现开箱即用。"

# L1 轻量目录浏览 & L2 混合检索（支持 --as-of 历史时间点回溯）
memloom index --scope project:memloom
memloom search "FTS5 零编译" --scope project:memloom

# MINJA 安全边界的会话级异步预取（同 session 自动去重）
memloom prefetch "SQLite 索引怎么实现？" --session demo-1 --max-tokens 600

# 运行离线 Dream 整合、生成 <=200 行 MEMORY.md 与 wiki/ 专题页
memloom dream --dry-run
memloom dream --force

# 启动本地极简 Web UI（含 Dream & Wiki 与 Prefetch Inspector 面板）
memloom serve --port 4317
```

---

## CLI 命令一览

| 命令 | 说明 |
| :--- | :--- |
| `memloom init [--dir <path>]` | 初始化 Vault 目录与 `.memloom/config.json` |
| `memloom add <title> --content <text> [--type ...] [--scope ...] [--tags ...] [--valid-from ...] [--trust ...] [--inbox]` | 新增记忆（自动检测相似/冲突并提示） |
| `memloom get <id> [--track] [--json]` | 查看单条记忆的完整 Markdown 与元数据 |
| `memloom update <id> [--title ...] [--content ...] [--scope ...] [--tags ...] [--status ...] [--json]` | 原地修改已有记忆并自动同步索引 |
| `memloom flag-review <id> [--reason <text>] [--clear]` | 标记或清除记忆的 `needsReview` 待审状态 |
| `memloom delete <id> [--json]` | 从 Vault 与 SQLite 索引中永久删除记忆 |
| `memloom index [--scope ...] [--types ...] [--status ...] [--as-of <iso>] [--limit 50] [--json]` | L1 渐进式披露轻量目录 |
| `memloom search <query> [--scope ...] [--as-of <iso>] [--types ...] [--limit 10] [--include-superseded] [--json]` | 混合检索与双时间轴回溯 |
| `memloom prefetch <query> --session <id> [--scope ...] [--max-tokens 600] [--min-score ...] [--as-of <iso>] [--allow-auto-trust] [--json]` | 会话级去重、MINJA 防投毒的轮次预取 |
| `memloom dream [--dry-run] [--force] [--record-session] [--no-wiki] [--auto-merge] [--max-lines 200] [--json]` | 离线四阶段整合、相对日期规范化、`MEMORY.md` 与 `wiki/` 编译 |
| `memloom observe <jsonl-file> [--session <id>] [--observe-threshold <n>] [--reflect-threshold <n>] [--json]` | 对 JSONL 对话运行 Observer + Reflector 观测压缩 |
| `memloom install-ide [--target <ide>]` | 安装或更新受支持 IDE 的 MemLoom 插件、规则与 Hooks 配置 |
| `memloom inbox` / `approve <id>` / `reject <id>` | 审阅、批准（自动提升为 `verified`）或拒绝候选记忆 |
| `memloom supersede <oldId> --title <t> --content <c> [--effective-at <iso>]` | 替代旧记忆并自动写入双时间轴 `validTo`/`validFrom` |
| `memloom ingest <connector> [--path <dir>] [--url <url>] [--auto-approve]` | 运行增量采集（支持 `local-files`、`antigravity`、`agent-jsonl`、`markdown-dir`、`bookmarks-json`、`web-url`、`pdf`） |
| `memloom embeddings status [--no-probe] [--json]` | 查看当前 Embedding 预设、索引维度与本机 Ollama 可用状态 |
| `memloom embeddings use <preset> [--model ...] [--endpoint ...] [--api-key-env ...] [--reindex]` | 一键切换本地语义 Embedding 预设（`hash-local`、`ollama-bge-m3`、`ollama-nomic`、`ollama-qwen3`、`openai-small`、`custom`） |
| `memloom embeddings test [query] [--json]` | 对当前 Embedding 提供方执行实时延迟与维度冒烟测试 |
| `memloom switches [--json]` | 查看 6 大功能开关及 `MEMLOOM_ZERO_TOKEN_MODE` 状态 |
| `memloom toggle <feature> <on\|off>` | 切换 `.memloom/config.json` 中的单个功能开关 |
| `memloom sync [--json]` | 将 Markdown Vault 增量变更同步至 SQLite 索引 |
| `memloom stats\|health [--json]` | 查看 Vault 统计、冷热水位与 Dream 熔断器状态 |
| `memloom reindex` | 基于 Markdown 文件全量重建 `.memloom/index.sqlite` |
| `memloom doctor` | 检查 Vault 状态、索引同步情况、Node/SQLite 与 Embedding 配置 |
| `memloom mcp [--dir <path>]` | 启动标准 MCP stdio 服务 |
| `memloom serve [--port 4317] [--dir <path>]` | 启动本地 HTTP API 与内置 Web UI |

---

## MCP 接入（Antigravity / Cursor / Claude Code / Codex）

### 提供的 MCP Tools（54 个）

共注册 **54** 个 MCP Tools：**16** 个模型侧 `memory_*` 工具、**1** 个面板入口（`open_memloom`）以及 **37** 个隐藏的 `app_*` 面板工具。

| Tool 名称 | 功能 |
| :--- | :--- |
| `memory_index` | **L1 目录**：快速浏览轻量元数据，不加载完整正文 |
| `memory_search` | **L2 检索**：混合检索（支持 `asOf` 双时间轴回溯与 `matchedTerms`） |
| `memory_get` | **L3 正文**：按 ID 获取完整 Markdown 并记录访问次数 |
| `memory_prefetch` | 会话级去重、MINJA 安全边界的轮次预取 |
| `memory_timeline` | 查看记忆的替代演进谱系与双时间轴历史 |
| `memory_flag_review` | 标记或清除记忆的 `needsReview` 待审状态 |
| `memory_save` | 保存记忆（支持 `active` / `inbox` / `validFrom` / `trustLevel`） |
| `memory_update` | 原地更新已有记忆的元数据或正文内容 |
| `memory_delete` | 从 Vault 与索引中永久删除指定记忆 |
| `memory_supersede` | 替代过时记忆，自动维护双向谱系与有效期 |
| `memory_merge` | 将新信息合并补充到已有记忆中 |
| `memory_list_inbox` | 查看待审阅的 Inbox 列表 |
| `memory_triage` | 对 Inbox 候选执行 `approve`（提升为 `verified`）或 `reject` |
| `memory_ingest` | 触发指定连接器的增量采集 |
| `memory_dream` | 运行离线 Dream 整合与 Wiki 编译 |
| `memory_stats` | 查看 Vault 与索引统计信息 |

### 提供的 MCP Resources（6 个）

- `ui://memloom/app.html` — 内置原生 MCP App UI 面板（`text/html`）
- `memloom://memory-md` — `<=200` 行的 `<vault>/MEMORY.md` L1 索引（`text/markdown`）
- `memloom://ops-index` — 编译后的已验证复盘与规则运维索引（`text/markdown`）
- `memloom://stats` — Vault 与索引健康统计（`application/json`）
- `memloom://inbox` — 当前待审阅的 Inbox 候选列表（`application/json`）
- `memloom://memory/{id}` — 按 ID 读取单条完整 Markdown 记忆的资源模板（`text/markdown`）

### 原生 Antigravity 插件与内置 UI 面板（MCP App）

一键构建并安装至 Antigravity（内置左侧边栏全屏工作区 `global` 与右侧边栏面板 `aux_pane`，开箱即用）：

```bash
npm run build
npm run install:agy-plugin -- --init-vault
```

插件目录 [`plugins/antigravity/`](./plugins/antigravity/README.md) 内置了 `plugin.json`、`assets/logo.svg`、`mcp_config.json`（暴露 `open_memloom` 面板入口、16 个模型侧 `memory_*` 工具与 37 个隐藏的 `app_*` 面板工具，共 54 Tools / 6 Resources，支持默认中文 + 英文切换）、三层渐进式召回规则（`rules/AGENTS.md`）、收件箱整理技能（`skills/memloom-triage/SKILL.md`）以及适配桌面 GUI 环境的生命周期 Hook（`hooks.json`）。Cursor 与 Claude Code 配置方式同样见该文档。

### 本地目录与第三方笔记软件导入（v0.4）

- 支持任意本机目录或单文件批量导入（`memloom ingest local-files --path <目录或文件>`，或在内置 UI 的 **导入与设置** / **数据源与导入** 中直接填写路径或拖入文件）。
- 原生支持 10 种格式：Markdown (`.md`/`.markdown`)、纯文本 (`.txt`)、网页 (`.html`/`.htm`)、PDF (`.pdf`)、Word (`.docx`)、有道云笔记 (`.note` 现代 JSON 与旧版 XML)、印象笔记 / Evernote (`.enex`) 以及书签 JSON (`.json`)，全程自动脱敏敏感密钥并严格限制符号链接越界。

---

## 文档、贡献与安全

- 系统架构与存储不变量：[`docs/architecture.md`](./docs/architecture.md)
- 8 条自治治理宪法：[`docs/governance-constitution.md`](./docs/governance-constitution.md)
- 贡献指南与测试命令：[`CONTRIBUTING.md`](./CONTRIBUTING.md)
- 隐私威胁模型与漏洞上报：[`SECURITY.md`](./SECURITY.md)
- 本项目基于 [MIT License](./LICENSE) 开源。
