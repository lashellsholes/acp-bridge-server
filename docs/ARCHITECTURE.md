# `acp-bridge-server` 架构方案（双模：外部 ACP Bridge + 内置直连 API 的 ACP Server）

本文档定义 `acp-bridge-server` 的完整架构：**零 Chrome 插件、纯 HTTP（POST + SSE）、本机 SSH 端口映射直开 `http://127.0.0.1:12345`**，同时支持两种 Provider 形态并统一到同一套标准 ACP v1 协议界面：

- **Mode A · 外部 ACP CLI Bridge（`kind: "stdio"`）**：调用 VPS 上已经登录好的 `gemini --acp`、`devin acp`、`codex-acp`、`agent acp`（Cursor）、`dsh --profile acp`、`opencode acp` 或任意自定义 ACP CLI。
- **Mode B · 内置直连 API 的 ACP Server（`kind: "direct-api"`）**：使用 `@agentclientprotocol/sdk` 的 `AgentSideConnection` 实现标准 ACP v1 Server，**直接请求你配置好的大模型 API 地址**（OpenAI 兼容接口 / Anthropic / Gemini 原生接口），既可直接在 Web UI 里使用，也支持 `--acp-server` 模式以标准 `stdio` 暴露给 Zed / JetBrains 等外部 ACP 客户端。

---

## 1. 设计原则

1. **一套协议通吃双模**：无论后端是外部 CLI 还是内置直连 API，往上暴露的都是**完全一致的标准 ACP v1 JSON-RPC 2.0 协议**，前端零分支特判。
2. **浏览器直开、零插件、纯 HTTP（POST + SSE）**：无 WebSocket；上行 `POST /api/providers/:id/rpc`（返回 `202`），下行 `GET /api/providers/:id/events`（SSE + `Last-Event-ID` 断点补帧）。
3. **VPS 零公网暴露**：只监听 `127.0.0.1:12345`，走 OpenSSH 端口映射，附带 Bearer Token + 严格同源 `Origin` 校验。
4. **Web 设置中心全托管**：在浏览器页面内手动增删改任意 `stdio` Provider 或 `direct-api` Provider，持久化到 VPS `~/.config/acp-bridge-server/config.json`，并支持一键「🔌 测试连通性 / ACP 握手」。

---

## 2. 总体架构

```mermaid
flowchart LR
    subgraph Local["本机"]
        Tab["Chrome 独立标签页\nhttp://127.0.0.1:12345\n(对话 / 会话 / 审批 / Provider & API 设置中心)"]
        SSH["SSH 端口映射\nssh -N -L 127.0.0.1:12345:127.0.0.1:12345 user@vps"]
        Tab <-->|"同源纯 HTTP:\nGET  / (UI)\nCRUD /api/providers & /api/settings\nPOST /api/providers/:id/rpc\nGET  /api/providers/:id/events (SSE)"| SSH
    end

    subgraph VPS["远程 VPS (仅监听 127.0.0.1:12345)"]
        Srv["server/ (Node.js 24 node:http)\n静态托管 + Config 持久化 + Auth + Ring Buffer"]
        Cfg["~/.config/acp-bridge-server/config.json"]
        Srv <--> Cfg

        subgraph Transport["统一 AcpTransport 抽象层"]
            StdioT["StdioAcpTransport\n(spawn 子进程 stdio NDJSON)"]
            BuiltinT["DirectApiAcpTransport\n(进程内 AgentSideConnection)"]
        end
        Srv <--> StdioT
        Srv <--> BuiltinT

        subgraph External["Mode A: 已登录的外部 ACP CLI"]
            CLI["gemini --acp / devin acp /\ncodex-acp / agent acp / dsh / opencode"]
        end
        subgraph DirectAPI["Mode B: 直连 LLM API"]
            API["OpenAI-Compatible (DeepSeek/OpenRouter/vLLM/NewAPI...)\nAnthropic Messages API\nGoogle Gemini API"]
            Tools["可选内置 Coding Tools\n(read/write/edit/grep/shell + ACP 权限审批)"]
        end
        StdioT <--> CLI
        BuiltinT <--> API
        BuiltinT <--> Tools
    end

    SSH <-->|"SSH 加密隧道"| Srv
```

---

## 3. 统一 Provider 数据模型（`stdio` + `direct-api`）

两类 Provider 共存在 `config.json` 的 `providers` 数组中，通过 `kind` 区分：

### 3.1 `kind: "stdio"`（外接 VPS 已登录 ACP CLI）

```json
{
  "id": "codex",
  "kind": "stdio",
  "name": "Codex",
  "command": "codex-acp",
  "args": [],
  "env": {},
  "defaultCwd": "/home/yser/Projects",
  "enabled": true
}
```

内置一键预设模板（自动 `which` 探测二进制与路径，继承 VPS 登录态）：

| 预设 | 默认 `command` | 默认 `args` | 复用 VPS 登录态 |
|---|---|---|---|
| **Gemini CLI** | `gemini` | `["--acp"]`（旧版可改 `--experimental-acp`） | `~/.gemini` |
| **Devin** | `devin` | `["acp"]` | `devin auth login` |
| **Codex** | `codex-acp`（备选 `npx -y @zed-industries/codex-acp`） | `[]` | `codex login` (`~/.codex`) |
| **Cursor Agent** | `agent`（常见 `~/.local/bin/agent`） | `["acp"]` | Cursor CLI 登录 |
| **DSH** | `dsh` | `["--profile", "acp"]` | `dsh` 本地配置 |
| **OpenCode** | `opencode` | `["acp"]` | `opencode` 本地配置 |
| **Claude Code** | `claude-agent-acp` | `[]` | Claude Code 登录 |

### 3.2 `kind: "direct-api"`（内置 ACP Server 直连 API 地址）

```json
{
  "id": "deepseek-api",
  "kind": "direct-api",
  "name": "DeepSeek API (Direct ACP)",
  "apiFormat": "openai-compatible",
  "baseUrl": "https://api.deepseek.com/v1",
  "apiKey": "",
  "apiKeyEnv": "DEEPSEEK_API_KEY",
  "models": ["deepseek-chat", "deepseek-reasoner"],
  "defaultModel": "deepseek-reasoner",
  "systemPrompt": "You are a concise, accurate software engineering assistant.",
  "toolsMode": "coding-agent",
  "defaultCwd": "/home/yser/Projects",
  "enabled": true
}
```

**核心字段说明：**
- **`apiFormat`**：
  - `"openai-compatible"`（M1 首发，覆盖 OpenAI / DeepSeek / OpenRouter / SiliconFlow / Qwen / Moonshot / Ollama / vLLM / OneAPI / NewAPI 等绝大多数中转站与私有部署！）
  - `"anthropic"`（Anthropic Messages API，含 `thinking` 块映射为 ACP `thought`）
  - `"gemini"`（Gemini `streamGenerateContent` 原生 API）
- **密钥安全**：支持 `apiKeyEnv`（优先读取 VPS 环境变量，不落明文）或直接填 `apiKey`（接口返回前端时自动脱敏为 `sk-***xxxx`，仅修改时覆盖）。
- **模型实时切换**：`models` 数组通过 ACP `configOptions` 原生下发，顶部下拉菜单发 `session/set_config_option` 即可实时切模型（如 `deepseek-chat` ↔ `deepseek-reasoner`），支持多模型拉取按钮（对 OpenAI 兼容端点调 `GET /models` 一键填充列表）。
- **`toolsMode`（两种运行档位）**：
  - **`"chat-only"`**：纯对话 + 流式思考（`reasoning_content` → ACP `agent_thought_chunk`）+ 流式正文（`agent_message_chunk`），无任何本地文件/命令权限，轻量零风险。
  - **`"coding-agent"`**：内置精简工具循环（`read_file`、`list_dir`、`search_files`、`write_file`、`edit_file`、`run_shell`），所有路径受 `allowedCwds` 校验，其中**写文件与执行命令前强制发标准 ACP `session/request_permission`** 等待页面人工审批（也可按全局策略放行只读工具）。
- **独立 `stdio` ACP Server 与 Zed 接入能力**：
  - 内置 `DirectApiAcpServer` 基于官方 `AgentSideConnection` 编写，只依赖一对标准 Web `ReadableStream / WritableStream`：
    - 在 Web 服务内：接内存 `TransformStream`，零子进程开销直接走 HTTP+SSE；
    - 命令行启动 `node server/dist/cli.js --acp-server --provider deepseek-api`：直接接 `process.stdin / process.stdout`，可立刻通过 `"type": "custom"` 配进 **Zed / JetBrains**（支持 Remote SSH 或 `ssh -T` 透传）；
    - 命令行启动 `node server/dist/cli.js --stdio-proxy --url http://127.0.0.1:12345 --provider <id>`：作为极薄本地 `stdio ↔ HTTP+SSE` 垫片，让本机 Zed 直接复用已映射的 `127.0.0.1:12345` 服务。
  - Web 设置页每个 Provider 卡片内置 **「📋 复制 Zed 配置」** 按钮，一键生成可粘进 `~/.config/zed/settings.json` 的 `agent_servers` 片段。

---

## 4. 服务端内部抽象与纯 HTTP 接口（`server/`）

### 4.1 统一 `AcpTransport` 接口

```ts
export interface AcpTransport {
  readonly kind: 'stdio' | 'direct-api';
  readonly running: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  send(msg: unknown): Promise<void>;            // 写入 stdin 或内存 stream
  onMessage(cb: (msg: unknown) => void): () => void;
  onDiag(cb: (ev: DiagEvent) => void): () => void;
}
```

### 4.2 纯 HTTP 端点（仅监听 `127.0.0.1:12345`）

除 `GET /`（静态页）与 `GET /api/health` 外，全部 `/api/*` 校验 `Authorization: Bearer <token>` 与同源 `Origin`：

| 分类 | 方法与路径 | 说明 |
|---|---|---|
| **静态与健康** | `GET /`、`GET /api/health` | 托管 `web/dist`；健康检查 |
| **Provider 管理** | `GET/POST /api/providers`<br>`PUT/DELETE /api/providers/:id` | 统一管理 `stdio` 与 `direct-api` 两类 Provider（含二进制探测 / 密钥脱敏） |
| **测试与拉模型** | `POST /api/providers/:id/probe`<br>`POST /api/providers/:id/fetch-models` | `stdio` 跑 `initialize` 握手探测；`direct-api` 测试端点连通并可选拉取 `/models` 列表 |
| **全局设置** | `GET/PUT /api/settings` | `allowedCwds`、`favoriteCwds`、`defaultProviderId`、`permissionPolicy`、`mcpPresets` |
| **生命周期** | `POST /api/providers/:id/start`<br>`POST /api/providers/:id/stop` | 启动/复用或停稳关闭指定 Provider |
| **ACP 通道** | `POST /api/providers/:id/rpc`<br>`GET /api/providers/:id/events` | 上行 JSON-RPC 2.0（返回 `202`）；下行 SSE（`event: acp` + `id: <seq>` + `Last-Event-ID` 补帧；`event: diag`；每 15s `: keepalive`） |

---

## 5. 分阶段实施路线图

- **M1（双模最小闭环 + Web 设置中心）**：
  - `server/`：纯 HTTP + SSE 通道、Token 鉴权、Provider CRUD（同时支持 `stdio` 与 `direct-api`）、`probe` 握手测试、**内置 `DirectApiAcpServer`（OpenAI-Compatible 流式推理/正文 + `chat-only` & `coding-agent` 工具循环 + `request_permission` + 独立 `--acp-server` stdio 模式）**、以及 `StdioAcpTransport`。
  - `web/`：顶部 Provider 切换栏、完整 **「⚙️ 设置 / Providers」管理页（含手动新增/编辑/删除 `stdio` 与 `direct-api` Provider、拉取模型列表、一键测试握手）**、对话/会话/流式 Thought/Tool Call/权限审批弹窗/诊断抽屉。
  - **双实测验收**：本机用 `dsh --profile acp`（Mode A）+ 一个本地 mock/真实 OpenAI-Compatible API（Mode B）全部端到端跑通！
- **M2（多协议格式 & 会话持久化）**：补齐 `direct-api` 的 Anthropic / Gemini 原生适配器、SQLite/JSON 服务端会话持久化（支持内置 ACP Server 的 `session/list` / `session/resume` / `session/close`）、IndexedDB 前端消息缓存、断线 `Last-Event-ID` 无缝补帧、MCP 挂载。
- **M3（渲染与体验打磨）**：Diff 视图高亮、上下文 Token 用量条、常用工作区快切与快捷键。
