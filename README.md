# web-acp-bridge

极简的 **浏览器直连 + 纯 HTTP（POST + SSE）** ACP（Agent Client Protocol）远程客户端，用于通过 Chrome 直接调用远程 VPS 上**已经登录好的各类 ACP 服务**（**Gemini / Devin / Codex / Cursor / DSH / OpenCode / 任意自定义 Provider**）。

VPS 上运行一个单进程 Node.js 服务（仅监听 `127.0.0.1:8787`），同时提供 **Web UI（含 Provider 与全局设置管理）** 和 **纯 HTTP ↔ stdio ACP 桥接接口**；本机建一条 SSH 端口映射后，直接在 Chrome 标签页打开 **`http://127.0.0.1:8787`** 即可使用。

> 详细架构与接口设计见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

## 核心特性

- **零插件直开**：不需要装任何 Chrome 扩展，Chrome 开一个 Tab 访问 `http://127.0.0.1:8787`。
- **纯 HTTP（POST + SSE）**：无 WebSocket，兼容 `curl` 与 Chrome DevTools Network 直接排查。
- **直接复用 VPS 已登录态**：子进程默认继承 VPS 用户的 `HOME` / `PATH` 等环境变量，免二次登录，直接驱动已登录好的 `gemini --acp`、`devin acp`、`codex-acp`、`agent acp`（Cursor）、`dsh --profile acp`、`opencode acp`。
- **Web 内置 Provider 与设置管理**：页面内直接**新增 / 编辑 / 删除 / 启用 / 探测测试**任意 ACP Provider（支持一键导入常见预设或手动填写自定义 `command` / `args` / `env` / `cwd` / MCP Servers），配置持久化在 VPS 端 `~/.config/web-acp-bridge/config.json`。
- **零公网暴露**：VPS 仅监听 `127.0.0.1:8787`，全部流量走 OpenSSH 端口映射；支持 Bearer Token + 严格同源校验。

```text
Chrome Tab: http://127.0.0.1:8787
        │  同源纯 HTTP (Bearer Token):
        │  - GET  /                              (Web UI: 对话 + 会话 + Provider 设置)
        │  - CRUD /api/providers                 (手动增删改 Provider + 握手测试)
        │  - POST /api/providers/:id/rpc         (JSON-RPC 请求 / 权限审批回执)
        │  - GET  /api/providers/:id/events      (SSE 流 + Last-Event-ID 断线补帧)
        ▼
本机 SSH 隧道: ssh -N -L 127.0.0.1:8787:127.0.0.1:8787 user@vps
        ▼
VPS 127.0.0.1:8787 (server/: 静态托管 + Provider 配置持久化 + HTTP↔stdio ACP 桥)
        │  NDJSON over stdio (继承 VPS 用户登录态)
        ▼
gemini --acp | devin acp | codex-acp | agent acp (Cursor) | dsh --profile acp | opencode acp | 自定义 Provider
```

## 仓库结构

```text
web-acp-bridge/
├── docs/
│   └── ARCHITECTURE.md       # 架构方案、Provider 预设表、Settings 与 HTTP/SSE 约定
├── server/                   # VPS 端单进程 HTTP 服务（静态托管 + Provider CRUD + ACP 桥）
├── web/                      # 前端 UI（React + Vite + @agentclientprotocol/sdk）
└── README.md
```
