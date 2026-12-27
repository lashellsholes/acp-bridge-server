# browser-acp-client

极简的 **浏览器直连 + 纯 HTTP（POST + SSE）** ACP（Agent Client Protocol）远程客户端。

VPS 上启动一个单进程 Node.js 服务（仅监听 `127.0.0.1:8787`），同时提供 **Web UI 静态页** 与 **纯 HTTP ↔ stdio ACP 桥接接口**；本机建一条 SSH 端口映射后，直接在 Chrome 地址栏打开 **`http://127.0.0.1:8787`** 即可使用。

> 详细架构见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

## 为什么极简

- **免装任何 Chrome 插件**：不需要开开发者模式、不需要点扩展图标，直接开一个 Chrome Tab 访问 `http://127.0.0.1:8787`（也可以收藏书签或安装为 PWA）。
- **无 WebSocket**：纯 HTTP（`POST /api/profiles/:id/rpc` + `GET /api/profiles/:id/events` SSE）。
- **零公网暴露 / 免域名 / 免证书**：VPS 仅监听 `127.0.0.1:8787`，本机 `ssh -L` 转发。
- **天然同源**：页面与 API 同属 `http://127.0.0.1:8787`，无跨域折腾，同时通过 `Bearer Token` + 严格 `Origin` 校验防本机恶意网页跨站访问。

```text
Chrome Tab: http://127.0.0.1:8787
        │  同源纯 HTTP:
        │  - GET  /                              (前端 UI 静态页)
        │  - POST /api/profiles/:id/rpc          (JSON-RPC 请求 / 审批回执)
        │  - GET  /api/profiles/:id/events       (SSE 流 + Last-Event-ID 断线补帧)
        ▼
本机 SSH 隧道: ssh -N -L 127.0.0.1:8787:127.0.0.1:8787 user@vps
        ▼
VPS 127.0.0.1:8787 (单服务: 静态 UI 托管 + HTTP↔stdio ACP 桥)
        │  NDJSON over stdio
        ▼
dsh --profile acp  |  opencode acp  |  其他标准 ACP Agent
```

## 仓库结构

```text
browser-acp-client/
├── docs/
│   └── ARCHITECTURE.md       # 极简架构方案与 HTTP/SSE 协议约定
├── server/                   # VPS 端单进程 HTTP 服务（静态托管 + ACP stdio 桥）
├── web/                      # 前端 UI（React + Vite + @agentclientprotocol/sdk）
└── README.md
```
