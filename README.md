# acp-bridge-server

极简的 **浏览器直连 + 纯 HTTP（POST + SSE）** ACP（Agent Client Protocol）双模平台，零浏览器插件、零 WebSocket，同时具备两类能力：

1. **ACP Bridge 模式（`kind: "stdio"`）**：通过 `stdio` 驱动远程 VPS 上**已经登录好的外部 ACP CLI 服务**（**Antigravity CLI (`agy acp`) / Gemini CLI / Devin / Codex / Cursor / DSH / OpenCode / Claude Code / 自定义 CLI**），直接继承 VPS 登录态与环境变量。
2. **内置 ACP Server 模式（`kind: "direct-api"`）**：内置标准 ACP v1 Server（基于官方 `@agentclientprotocol/sdk` `AgentSideConnection`），**直接调用你配置好的大模型 API 地址**（OpenAI 兼容 / Anthropic / Gemini），支持纯对话与内置 Coding Tool Loop（文件读写/搜索/Shell + 标准 ACP `session/request_permission` 权限审批），并可一键作为独立 `stdio` ACP Server 供 Zed / JetBrains 直连。

VPS 上仅运行一个单进程 Node.js 服务（监听 `127.0.0.1:12345`），同时托管前端静态页、Provider/设置持久化与纯 HTTP ACP 通道；本机建一条 SSH 端口映射后，Chrome 直接开 Tab 访问 **`http://127.0.0.1:12345`** 即可。

> 详细架构与协议设计见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

## 统一双模架构

```text
Chrome Tab: http://127.0.0.1:12345  (零插件 · 同源纯 HTTP: POST /rpc + GET /events SSE)
        ▼  本机 SSH 隧道: ssh -N -L 127.0.0.1:12345:127.0.0.1:12345 user@vps
VPS 127.0.0.1:12345 (server/: 静态 UI + Provider/Settings CRUD + 统一 ACP 调度层)
        ├── [Mode A: stdio Bridge]  → agy acp | gemini --acp | devin acp | codex-acp | agent acp | dsh --profile acp | opencode acp | claude-agent-acp
        └── [Mode B: Built-in ACP Server] → 直连配置好的 API 地址 (OpenAI-Compatible / Anthropic / Gemini)
                                            ├── 纯对话模式 (chat-only)
                                            └── 内置 Coding Tool Loop (读写/搜索/Shell + 标准 ACP 权限审批)
```

## 快速开始

### 1. 在 VPS 上安装并构建

需要 Node.js >= 20.11 与 pnpm：

```bash
pnpm install
pnpm build
```

### 2. 启动服务（默认监听 `127.0.0.1:12345`）

```bash
./service.sh start
# 查看状态 / 重启 / 停止
./service.sh status
./service.sh restart
./service.sh stop
```

首次启动会自动在 `~/.config/acp-bridge-server/` 下生成：
- `config.json`（含 Antigravity `agy` / Gemini / Devin / Codex / Cursor / DSH / OpenCode / Claude Code 及直连 API 默认配置）
- `token`（600 权限的随机 Bearer Token；启动日志仅打印脱敏前缀 `acp_xxxx***`，完整令牌请通过 `cat ~/.config/acp-bridge-server/token` 读取）

也可通过环境变量自定义监听地址或端口：

```bash
HOST=127.0.0.1 PORT=12345 ./service.sh start
```

### 3. 本机建立 SSH 端口映射并打开浏览器

在本机终端执行：

```bash
ssh -N -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:12345:127.0.0.1:12345 user@your-vps
```

然后直接用 Chrome 打开 **`http://127.0.0.1:12345`**，在 VPS 上执行 `cat ~/.config/acp-bridge-server/token` 复制完整 Token 粘贴即可进入（启动日志仅展示脱敏前缀 `acp_xxxx***`）。

### 4. 在 Web UI 中管理 Provider

点击右上角 **⚙️ 设置** 可完成所有配置：
- **外部已登录 CLI（`stdio`）**：一键套用 Gemini / Devin / Codex / Cursor / DSH / OpenCode / Claude Code 模板或自定义命令，自动检测本机二进制路径，支持点击 **探测握手** 实测 ACP `initialize`。
- **内置直连 API（`direct-api`）**：配置 OpenAI 兼容 / Anthropic / Gemini 的 Base URL、API Key（或引用 VPS 环境变量名）、点击 **拉取 /models**、选择 `chat-only` 或 `coding-agent` 工具模式。
- **工作区白名单与权限策略**：配置 `allowedCwds`、常用目录、默认权限策略（每次询问 / 只读自动放行 / 全部自动放行）。
- **一键复制 Zed 配置**：每个 Provider 卡片上可直接点击 **Zed 配置** 生成 `agent_servers` JSON。

## Zed 编辑器接入

支持三种 CLI 运行模式：

```bash
# 模式 1（默认）：启动纯 HTTP+SSE 桥接与 Web UI 服务
node server/dist/cli.js --host 127.0.0.1 --port 12345

# 模式 2：将某个直连 API Provider 作为独立标准 stdio ACP Server 运行（适合 Zed Remote SSH）
node server/dist/cli.js --acp-server --provider <provider-id>

# 模式 3：本机 stdio <-> HTTP+SSE 代理，连接已映射的 127.0.0.1:12345 服务
node server/dist/cli.js --stdio-proxy --url http://127.0.0.1:12345 --provider <provider-id> --token <token>
```

在 Zed 的 `~/.config/zed/settings.json` 中添加自定义 Agent 示例：

```json
{
  "agent_servers": {
    "My Direct API Agent": {
      "type": "custom",
      "command": "/usr/bin/node",
      "args": [
        "/path/to/acp-bridge-server/server/dist/cli.js",
        "--acp-server",
        "--provider",
        "deepseek-api"
      ]
    }
  }
}
```

## Cordis 插件与 Harness 体系（全栈 MIT，零重型 SDK）

内核基于 `@deepseek-ai/cordis` 构建，提供 8 个核心接缝服务（`ctx.acp`、`ctx.providers`、`ctx.sessions`、`ctx.llm`、`ctx.tools`、`ctx.context`、`ctx.subagents`、`ctx.plugins`）与 8 个可热插拔内置插件：

1. **插件底座与观测/安全（阶段 1）**
   - `builtin:coding-tools`：为直连服务端注册可逆的工作区文件读写、搜索、Shell 工具集。
   - `builtin:audit-logger`：跨所有代理记录 RPC、审批与工具调用耗时（支持实时查看与 JSONL 落盘）。
   - `builtin:permission-guard`：对结构化文件工具与 ACP 权限请求执行确定性路径/白名单拦截，并对 `run_shell` 提供轻量异步防误操作护栏（Shell 主安全边界依赖 `mutating = true` 审批门控、`sanitizeChildEnv` 与 OS/容器隔离，而非完整 Bash 沙箱）。
   - `builtin:prompt-prefix`：跨代理（`agy`/`codex`/`dsh`/直连）统一注入全局指令前缀。
   - 支持本地插件目录 `~/.config/acp-bridge-server/plugins/*.mjs` 热扫描、一键生成示例模板与热重载。
2. **上下文控制套件（阶段 2）**
   - `builtin:context-assembler`：分段装配运行时环境与工作区规则文件（`AGENTS.md` / `CLAUDE.md` / `.acp-rules.md` / `MEMORY.md`）。
   - `builtin:tool-output-pruner`：超长工具输出自动裁剪并完整落盘至 `~/.config/acp-bridge-server/spills/`，同时折叠早期冗余工具结果。
   - `builtin:context-compactor`：达到窗口阈值自动摘要压缩，并支持直连会话 `/compact` 命令及顶部 **「上下文 / 交接」** 一键手动压缩与**跨服务会话交接（Handoff）**。
3. **统一子代理调度（阶段 3）**
   - `builtin:subagent-orchestrator`：注册 `spawn_subagent` / `wait_subagent` / `list_subagents` / `cancel_subagent` 工具，同时支持**内置直连隔离代理**与**外部已登录 ACP CLI（`agy` / `codex` / `dsh`）**并行派发；顶部 **「子代理」** 面板通过纯 HTTP SSE 实时推送进度并支持一键引用结果到主对话。

## DeepSeek Harness (`dsh`) 插件接入

仓库内置官方规范的 `dsh` 组合包插件 [dsh-plugin/](./dsh-plugin/README.md)（`dsh-plugin-acp-bridge`）。在 `dsh` 中安装后，即可通过本机或 SSH 映射的 `acp-bridge-server` 直接调用本机已登录的 **Codex / Antigravity (`agy`) / Gemini CLI (`gemini`) / Claude Code (`claude`) / Devin / Cursor**（以及其它已配置代理）：

```bash
# 1. 构建全部子包并启动 acp-bridge-server
pnpm build
./service.sh start

# 2. 安装到指定 dsh profile（如 web）
dsh plugin --profile web add /path/to/acp-bridge-server/dsh-plugin
```

安装后默认注册：
- 6 个原生 `dsh` 异步子代理工具：`acp_codex`、`acp_agy`、`acp_gemini`、`acp_claude`、`acp_devin`、`acp_cursor`（对应 `ctx.subagents` 提供方 `acp-bridge-*`）
- 2 个通用桥接工具：`acp_bridge_list_agents`（状态与 ACP 握手探测）与 `acp_bridge_delegate`（按需指定 `provider`/`readonly`/`model`/`cwd`）

## 仓库结构

```text
acp-bridge-server/
├── docs/
│   └── ARCHITECTURE.md       # 双模架构方案、Provider 模型、内置 ACP Server 与 HTTP/SSE 约定
├── dsh-plugin/               # DeepSeek Harness (dsh) 组合包插件（通过 HTTP+SSE 访问本机已登录 ACP 代理）
├── server/                   # VPS 单进程纯 HTTP 服务 + stdio Bridge + 内置 Direct-API ACP Server
├── web/                      # React + Vite 前端 UI（对话 / 会话 / 权限审批 / Provider 设置中心）
├── service.sh                # 一键启动 / 停止 / 重启 / 状态脚本
└── README.md
```
