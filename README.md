# browser-acp-client

极简的 **Chrome 扩展独立 Tab + 纯 HTTP（POST + SSE）** ACP（Agent Client Protocol）远程客户端，通过本机 SSH 端口映射安全驱动远程 VPS 上的 ACP Agent 服务（如 `dsh --profile acp`、`opencode acp` 等）。

> 详细设计见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

## 架构总览

- **无 WebSocket**：纯 HTTP（`POST /api/rpc` + `GET /api/events` SSE）。
- **无 Side Panel / 无额外 Web 站点**：就是一个 Chrome MV3 扩展，点击工具栏图标打开一个独立的 Chrome Tab，连接参数全部在插件内配置并持久化在 `chrome.storage.local`。
- **零公网暴露**：VPS 端 Bridge 只监听 `127.0.0.1:8787`，本机通过 `ssh -L` 端口映射直连。

```text
Chrome 扩展独立 Tab (chrome-extension://<id>/index.html)
        │  纯 HTTP (Bearer Token + CORS):
        │  - POST http://127.0.0.1:8787/api/rpc    (上行 JSON-RPC 请求/审批回执)
        │  - GET  http://127.0.0.1:8787/api/events (下行 SSE 流 + Last-Event-ID 补发)
        ▼
本机 SSH 隧道: ssh -N -L 127.0.0.1:8787:127.0.0.1:8787 user@vps
        ▼
VPS 127.0.0.1:8787 (packages/bridge: 极薄 Node.js 纯 HTTP 桥)
        │  NDJSON over stdio (stdout 仅协议流，stderr 独立诊断事件)
        ▼
dsh --profile acp  |  opencode acp  |  其他标准 ACP Agent
```

## 仓库结构（仅 2 个包）

```text
browser-acp-client/
├── docs/
│   └── ARCHITECTURE.md       # 极简架构方案与协议约定
├── packages/
│   ├── bridge/               # VPS 端极薄纯 HTTP ↔ stdio ACP 桥接服务
│   └── extension/            # Chrome MV3 扩展（点击图标打开独立 Tab + 插件内置配置 + ACP UI）
└── README.md
```

## 参考实现取舍

- **Zed**：能力协商驱动 UI、多 Agent Profile 配置（类 `agent_servers`）、`session/request_permission` 审批弹窗、Tool Call / Thought / Diff 渲染。
- **OpenCode (`opencode acp`)**：原生 stdio ACP Server、纯 HTTP + SSE 交互范式、纯净 `stdout` NDJSON。
- **DeepSeek Harness (`dsh` `0.3.0-rc.2`)**：基于 `@agentclientprotocol/sdk`，单连接多会话、每会话单 prompt 槽位 + 串行更新链、`session/list` / `session/resume` / `session/close` / `session/set_config_option`（`model` / `reasoning_effort`）及停稳式清理。
