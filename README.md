# acp-bridge-server

极简的 **浏览器直连 + 纯 HTTP（POST + SSE）** ACP（Agent Client Protocol）双模平台，同时具备两类能力：

1. **ACP Bridge 模式（`kind: "stdio"`）**：通过 `stdio` 驱动远程 VPS 上**已经登录好的外部 ACP CLI 服务**（**Gemini CLI / Devin / Codex / Cursor / DSH / OpenCode / Claude Code / 自定义 CLI**），直接继承 VPS 登录态。
2. **内置 ACP Server 模式（`kind: "direct-api"`）**：内置标准 ACP v1 Server（基于 `@agentclientprotocol/sdk` 的 `AgentSideConnection`），**直接调用你配置好的大模型 API 地址**（OpenAI 兼容 / Anthropic / Gemini），既可在 Web UI 里和外部 Agent 统一切换，也可作为独立 `stdio` ACP Server 被 Zed 等其他 ACP 客户端调用。

VPS 上仅运行一个单进程 Node.js 服务（监听 `127.0.0.1:8787`），同时托管前端静态页、Provider/设置持久化与纯 HTTP ACP 通道；本机建一条 SSH 端口映射后，Chrome 直接开 Tab 访问 **`http://127.0.0.1:8787`** 即可。

> 详细设计见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

## 统一双模架构

```text
Chrome Tab: http://127.0.0.1:8787  (零插件 · 同源纯 HTTP: POST /rpc + GET /events SSE)
        ▼  本机 SSH 隧道: ssh -N -L 127.0.0.1:8787:127.0.0.1:8787 user@vps
VPS 127.0.0.1:8787 (server/: 静态 UI + Provider/Settings CRUD + 统一 ACP 调度层)
        ├── [Mode A: stdio Bridge]  → gemini --acp | devin acp | codex-acp | agent acp | dsh --profile acp | opencode acp
        └── [Mode B: Built-in ACP Server] → 直连配置好的 API 地址 (OpenAI-Compatible / Anthropic / Gemini)
                                            ├── 纯对话模式 (chat-only)
                                            └── 内置 Coding Tool Loop (读写/搜索/Shell + 标准 ACP 权限审批)
```

## 仓库结构

```text
acp-bridge-server/
├── docs/
│   └── ARCHITECTURE.md       # 双模架构方案、Provider 模型、内置 ACP Server 与 HTTP/SSE 约定
├── server/                   # VPS 单进程 HTTP 服务 + stdio Bridge + 内置 Direct-API ACP Server
├── web/                      # 前端 UI（对话 / 会话 / 权限审批 / Provider 与 API 设置中心）
└── README.md
```
