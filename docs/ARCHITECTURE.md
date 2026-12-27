# `web-acp-bridge` 架构方案

本文档定义 `web-acp-bridge` 的完整工程架构：**零 Chrome 插件、纯 HTTP（POST + SSE）、本机 SSH 端口映射直开 `http://127.0.0.1:8787`**，用于在浏览器中统一管理和调用远程 VPS 上**已经登录好的各类 ACP 服务**（**Gemini / Devin / Codex / Cursor / DSH / OpenCode / 自定义 Provider**）。

---

## 1. 设计原则

1. **浏览器直开，零插件**：Chrome 新开 Tab 访问 `http://127.0.0.1:8787` 即可用（多台 VPS 映射到不同端口如 `8787` / `8788` 天然隔离）。
2. **纯 HTTP（POST + SSE），无 WebSocket**：上行 `POST /api/providers/:id/rpc`（返回 `202`），下行 `GET /api/providers/:id/events`（SSE + `Last-Event-ID` 断线补帧）。
3. **直接复用 VPS 已登录态**：Agent 子进程默认继承 VPS 当前用户的 `HOME` / `PATH` / `XDG_*` 环境（读取 `~/.gemini`、`~/.devin`、`~/.codex`、`~/.cursor` 等已有登录凭证），页面无需重复登录。
4. **Web UI 完整承载配置与 Provider 管理**：支持一键导入预设、手动新增/编辑/删除自定义 Provider、一键检测二进制与 ACP `initialize` 握手、管理工作区白名单和权限策略，配置持久化在 VPS 本地 JSON。
5. **标准 ACP v1（`@agentclientprotocol/sdk`）**：前端直接用官方 `ClientSideConnection`，按 `initialize` 返回的能力动态适配各家 Agent 差异。

---

## 2. 总体架构

```mermaid
flowchart LR
    subgraph Local["本机"]
        Tab["Chrome 独立标签页\nhttp://127.0.0.1:8787\n(会话/对话/审批 + Provider 设置中心)"]
        SSH["SSH 端口映射\nssh -N -L 127.0.0.1:8787:127.0.0.1:8787 user@vps"]
        Tab <-->|"同源纯 HTTP:\nGET  / (Web UI)\nCRUD /api/providers & /api/settings\nPOST /api/providers/:id/rpc\nGET  /api/providers/:id/events (SSE)"| SSH
    end

    subgraph VPS["远程 VPS (仅监听 127.0.0.1:8787)"]
        Srv["server/ (Node.js 24 node:http)\n静态托管 web/dist + Config 持久化\n+ Auth + 进程托管 + Ring Buffer"]
        Cfg["~/.config/web-acp-bridge/config.json\n(Providers / Allowed CWDs / MCP / 权限策略)"]
        Srv <--> Cfg
        subgraph Agents["已登录的 ACP Agent 子进程 (stdio NDJSON)"]
            Gemini["gemini --acp"]
            Devin["devin acp"]
            Codex["codex-acp"]
            Cursor["agent acp (Cursor)"]
            DSH["dsh --profile acp"]
            Custom["任意自定义 Provider"]
        end
        Srv <-->|"stdin / stdout"| Gemini
        Srv <-->|"stdin / stdout"| Devin
        Srv <-->|"stdin / stdout"| Codex
        Srv <-->|"stdin / stdout"| Cursor
        Srv <-->|"stdin / stdout"| DSH
        Srv <-->|"stdin / stdout"| Custom
    end

    SSH <-->|"SSH 加密隧道"| Srv
```

---

## 3. 内置常见 ACP Provider 预设（可一键启用或手动添加自定义）

Web 设置页内置以下常见模板，同时自动探测 VPS 上对应二进制是否已安装及路径，用户可任意修改或**手动添加全新 Provider**：

| Provider 预设 | 默认 `command` | 默认 `args` | VPS 登录前置条件（复用已有登录态） |
|---|---|---|---|
| **Gemini CLI** | `gemini` | `["--acp"]`（旧版可改为 `["--experimental-acp"]`） | 已在 VPS 完成 Google 账号 / Vertex AI / API Key 登录（读取 `~/.gemini`） |
| **Devin** | `devin` | `["acp"]` | 已在 VPS 执行 `devin auth login` |
| **Codex** | `codex-acp`（备选 `npx -y @zed-industries/codex-acp`） | `[]` | 已在 VPS 执行 `codex login`（读取 `~/.codex`） |
| **Cursor** | `agent`（常见路径 `~/.local/bin/agent`） | `["acp"]` | 已在 VPS 完成 Cursor CLI 登录 |
| **DeepSeek Harness (`dsh`)** | `dsh` | `["--profile", "acp"]` | 已配好 `dsh` 本地配置 |
| **OpenCode** | `opencode` | `["acp"]` | 已配好 `opencode` 凭证 |
| **Claude Code** | `claude-agent-acp`（备选 `npx -y @zed-industries/claude-code-acp`） | `[]` | 已完成 Claude Code 登录 |
| **Custom（手动添加）** | 任意可执行路径 | 任意参数数组 | 可附加自定义 `env` 键值与默认 `cwd` |

### 各家 ACP 能力差异适配（参考 Zed / OpenCode / DSH）

- **能力驱动 UI**：不写死功能，根据 `initialize` 返回的 `agentCapabilities` 动态开关「加载历史 (`session/load`)」「恢复会话 (`session/resume`)」「会话列表 (`session/list`)」「图片输入」「MCP 挂载」。
- **本地消息历史兜底**：如 `dsh-acp` 支持 `session/resume` 但不回放旧消息，前端在浏览器 IndexedDB 按 `(providerId, sessionId)` 保存对话记录，恢复会话时自动衔接。
- **动态模型 / 推理档位**：工具栏直接渲染 Agent 返回的 `configOptions`（如 `model`、`reasoning_effort`、`mode`），通过 `session/set_config_option` 实时下发。
- **权限审批策略**：完整承接 `session/request_permission`，支持在 Web 设置里配置默认模式（`每次弹窗询问` / `自动放行只读工具` / `本会话记住同类选择`），高危写入/执行默认人工确认。
- **日志严格隔离**：所有子进程 `stderr` 走独立 SSE `event: diag` 进入前端「诊断抽屉」，绝不污染 `stdout` NDJSON 协议流。

---

## 4. Web 设置中心设计（承载 Provider 与全局配置）

Web UI 顶部固定提供 **「⚙️ 设置 / Providers」** 入口（独立设置视图或全屏抽屉），包含 4 个标签页：

1. **Providers（核心）**
   - **列表视图**：展示所有已配置的 Provider、VPS 上命令检测状态（`✓ 已找到 /path/to/bin` 或 `✗ 未找到`）、运行中状态（运行/停止）、快捷「测试握手 / 启动 / 停止 / 编辑 / 删除」。
   - **手动添加 / 编辑表单**：
     - `id`（唯一标识）、`name`（显示名）、`command`（可执行文件或绝对路径）、`args`（参数列表，支持命令行一键拆分）
     - `defaultCwd`（默认工作目录）
     - `env`（额外环境变量键值对，默认继承 VPS 当前用户环境，支持掩码显示敏感值）
     - `enabled`（是否在顶部切换栏显示）
     - **一键导入模板**：点 Devin / Codex / Cursor / DSH / OpenCode / Claude Code 快速填表，再按自己 VPS 实际路径微调。
   - **「🔌 测试 ACP 握手」**：后端临时拉起该 Provider 发送标准 `initialize`，返回并展示 `agentInfo.name/version`、`protocolVersion`、支持的 `agentCapabilities` 以及 `stderr` 诊断（测完立即退出子进程），几秒内确认可用性。
2. **工作区与安全（Workspaces & Security）**
   - `allowedCwds`：允许打开的 VPS 目录白名单（如 `/home/yser/Projects`），所有 `session/new` / `session/resume` 经 `realpath` 校验防止越权。
   - 常用工作区书签列表（新建会话时下拉快选）。
   - Token 管理（本地浏览器保存的 Bearer Token，支持查看 SSH 映射命令并一键复制）。
3. **权限与审批策略（Permissions）**
   - 默认审批模式（每次询问 / 仅自动放行只读类选项 / 手动规则）。
4. **MCP Servers 预设**
   - 维护常用 `stdio` / `http` MCP Server 定义，新建会话时按需勾选传入 `session/new` 的 `mcpServers`。

### VPS 配置文件结构（`~/.config/web-acp-bridge/config.json`）

```json
{
  "version": 1,
  "allowedCwds": ["/home/yser/Projects"],
  "favoriteCwds": ["/home/yser/Projects/web-acp-bridge"],
  "defaultProviderId": "dsh",
  "permissionPolicy": "ask",
  "mcpPresets": [],
  "providers": [
    {
      "id": "gemini",
      "name": "Gemini CLI",
      "command": "gemini",
      "args": ["--acp"],
      "env": {},
      "defaultCwd": "/home/yser/Projects",
      "enabled": true
    },
    {
      "id": "devin",
      "name": "Devin",
      "command": "devin",
      "args": ["acp"],
      "env": {},
      "defaultCwd": "/home/yser/Projects",
      "enabled": true
    },
    {
      "id": "codex",
      "name": "Codex",
      "command": "codex-acp",
      "args": [],
      "env": {},
      "defaultCwd": "/home/yser/Projects",
      "enabled": true
    },
    {
      "id": "cursor",
      "name": "Cursor Agent",
      "command": "agent",
      "args": ["acp"],
      "env": {},
      "defaultCwd": "/home/yser/Projects",
      "enabled": true
    },
    {
      "id": "dsh",
      "name": "DeepSeek Harness (dsh)",
      "command": "dsh",
      "args": ["--profile", "acp"],
      "env": {},
      "defaultCwd": "/home/yser/Projects",
      "enabled": true
    }
  ]
}
```

---

## 5. 纯 HTTP 接口约定（`server/`）

监听 `127.0.0.1:8787`；除 `GET /`（静态页）和 `GET /api/health` 外，全部 `/api/*` 校验 `Authorization: Bearer <token>` 并拒绝非同源 `Origin`：

| 分类 | 方法与路径 | 说明 |
|---|---|---|
| **静态与健康** | `GET /`、`GET /api/health` | 托管 `web/dist` 前端；返回服务版本与运行时间 |
| **Provider CRUD** | `GET /api/providers`<br>`POST /api/providers`<br>`PUT /api/providers/:id`<br>`DELETE /api/providers/:id` | 列出（附带二进制 `which` 探测与进程状态）、手动添加、修改、删除 Provider，原子写回 `config.json` |
| **握手探测** | `POST /api/providers/:id/probe` | 临时启动子进程跑一次标准 ACP `initialize` 校验，返回能力与耗时并立即清理 |
| **全局设置** | `GET /api/settings`<br>`PUT /api/settings` | 读写 `allowedCwds`、`favoriteCwds`、`defaultProviderId`、`permissionPolicy`、`mcpPresets` |
| **进程控制** | `POST /api/providers/:id/start`<br>`POST /api/providers/:id/stop` | 启动（或复用）/ 停稳关闭指定 Provider 的常驻 ACP 子进程 |
| **ACP 协议通道** | `POST /api/providers/:id/rpc`<br>`GET /api/providers/:id/events` | 上行 JSON-RPC 2.0 写入 `stdin`（立即返回 `202`）；下行 SSE（`event: acp` 带 `id: <seq>` + `Last-Event-ID` Ring Buffer 补发；`event: diag` 推 `stderr` 与生命周期；每 15s `: keepalive` 保活） |

---

## 6. 实施路线图

- **M1（核心闭环 + Provider 设置中心）**：
  - `server/`：纯 HTTP + SSE 桥、Token 鉴权、Provider CRUD + `which` 探测 + `initialize` 握手测试、配置持久化、`dsh`/`devin`/`codex`/`cursor`/`opencode` 预设。
  - `web/`：顶部 Provider 切换栏、完整 **Settings / Providers 管理页（支持手动添加/编辑/删除/探测）**、基于 `@agentclientprotocol/sdk` 的 `initialize` → `session/new` → 流式对话 → `session/cancel` → `session/request_permission` 审批卡片 + `stderr` 诊断抽屉。
  - 本机使用 `dsh --profile acp` 端到端实测通过。
- **M2（多会话与配置完善）**：`session/list` / `session/resume` / `session/close`、`session/set_config_option`（动态模型/思考强度）、IndexedDB 本地消息缓存、断线 `Last-Event-ID` 无缝补帧、MCP 预设勾选。
- **M3（渲染与体验打磨）**：Thought 折叠块、Tool Call 参数/结果与 Diff 高亮、上下文用量进度条、常用工作区快切与快捷键。
