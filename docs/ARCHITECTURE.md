# `browser-acp-client` 架构方案（纯 HTTP + SSH 映射 + Chrome 扩展独立 Tab）

本文档定义 `browser-acp-client` 的极简工程架构：通过 **本机 SSH 端口映射 + 纯 HTTP（POST + SSE）**，让一个 **Chrome 扩展独立 Tab** 远程驱动 VPS 上的标准 ACP（Agent Client Protocol）Agent 服务（如 `dsh --profile acp`、`opencode acp` 等）。

---

## 1. 设计原则（做减法）

1. **只用纯 HTTP，不上 WebSocket**：上行 `POST /api/rpc`（立即返回 `202`），下行 `GET /api/events`（标准 SSE，原生支持 `Last-Event-ID` 断线补帧）；兼容 `curl` 和 Chrome DevTools Network 面板直接排查。
2. **只做 Chrome 扩展独立 Tab，不做 Side Panel、不额外建 Web 站**：点击 Chrome 扩展图标直接打开/聚焦一个独立 Tab（`chrome-extension://<id>/index.html`）；VPS 映射地址、Token、默认 Profile、工作区路径全部保存在插件自己的 `chrome.storage.local` 配置里。
3. **只走本机 SSH 端口映射，VPS 零公网暴露**：Bridge 只绑定 `127.0.0.1:8787`，免域名、免 TLS 证书、免反向代理，直接复用现有 SSH Key 与跳板机。
4. **严格遵循标准 ACP v1（`@agentclientprotocol/sdk`）**：不魔改协议、不假设私有扩展字段，按 `initialize` 能力协商动态适配 `dsh`、`opencode` 等不同 Agent。

---

## 2. 总体架构

```mermaid
flowchart LR
    subgraph Local["本机"]
        Tab["Chrome 扩展独立 Tab\nchrome-extension://<id>/index.html\n(配置 + 会话 + 对话 + 审批 + 诊断)"]
        SSH["SSH 端口映射\nssh -N -L 127.0.0.1:8787:127.0.0.1:8787 user@vps"]
        Tab <-->|"HTTP POST /api/rpc\nHTTP GET /api/events (SSE)\nAuthorization: Bearer <token>"| SSH
    end

    subgraph VPS["远程 VPS (仅监听 127.0.0.1:8787)"]
        Bridge["packages/bridge\nNode.js 24 纯 HTTP 桥\n(Auth + Profile 管理 + Ring Buffer)"]
        subgraph Agents["ACP Agent 子进程 (stdio NDJSON)"]
            DSH["dsh --profile acp"]
            OC["opencode acp"]
        end
        Bridge <-->|"stdin / stdout (NDJSON)"| DSH
        Bridge <-->|"stdin / stdout (NDJSON)"| OC
    end

    SSH <-->|"SSH 加密隧道"| Bridge
```

### 仅 2 个包，职责清晰

| 包 | 定位 | 技术选型 | 核心职责 |
|---|---|---|---|
| `packages/bridge` | VPS 端极薄 HTTP 桥 | Node.js 24 (`node:http`) + `zod` | 监听 `127.0.0.1:8787`；Bearer Token + CORS 校验；按 Profile 启停 ACP 子进程；`POST /api/rpc` 写 `stdin`；`GET /api/events` (SSE) 推 `stdout` 与 `stderr` 诊断事件；内存 Ring Buffer 支持 `Last-Event-ID` 重连补发；`ALLOWED_CWDS` 白名单校验 |
| `packages/extension` | Chrome MV3 扩展 | React + Vite + TypeScript + Tailwind + `@agentclientprotocol/sdk` | 点击图标打开/聚焦独立 Tab；内置连接与 Profile 配置（存 `chrome.storage.local`）；将 `POST /api/rpc` + `SSE` 封装为标准 Web `Stream` 接入官方 `ClientSideConnection`；完整会话、流式消息、Thought、Tool Call、模型切换、权限审批与诊断 UI |

---

## 3. 参考实现的取舍（Zed / OpenCode / DSH）

| 维度 | **Zed** | **OpenCode (`opencode acp`)** | **DSH (`dsh --profile acp`, 0.3.0-rc.2)** | **本仓库做法** |
|---|---|---|---|---|
| **协议接入** | 标杆 ACP Client | 原生 stdio ACP Server | `@agentclientprotocol/sdk@1.4.0` 标准 ACP v1 | 扩展侧直接用 `@agentclientprotocol/sdk` 的 `ClientSideConnection`，只换底层 HTTP+SSE Stream 适配 |
| **多 Agent 切换** | `agent_servers` 配置 | 独立会话进程 | 单进程多会话 | Bridge 用 Profile 配置文件统一托管 `dsh` / `opencode` / 自定义命令 |
| **会话恢复** | `session/load` 回放 | 独立会话 | `session/list` + `session/resume` + `session/close`（**无 `session/load` 回放**） | 按 `initialize` 返回能力动态适配；扩展用本地 IndexedDB 缓存消息历史，避免 `dsh` resume 后页面空白 |
| **模型与推理配置** | 下拉切换 | 支持路由 | `session/set_config_option`（`model` / `reasoning_effort`） | 工具栏动态渲染服务端返回的 `configOptions`，不写死模型名 |
| **工具与权限** | `fs/*` + `terminal/*` + `request_permission` | 工具 + 权限 | 仅 `session/request_permission`（无 `fs/*`/`terminal/*`） | 文件与命令都在 VPS 上执行；扩展重点做好 `session/request_permission` 交互审批卡片 |
| **日志隔离** | 独立日志 | 纯净 `stdout` | `stdout` 仅走协议流量，日志走 `stderr` | Bridge 单独以 `event: diag` 转发 `stderr`，绝不污染 JSON-RPC 流 |

---

## 4. 纯 HTTP 桥接接口约定（`packages/bridge`）

所有接口均只监听 `127.0.0.1`（默认端口 `8787`），除 `/api/health` 外均需携带 `Authorization: Bearer <token>`，并开启严格 CORS（允许 `chrome-extension://*`）：

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | 连通性探测（返回 `{ ok: true, version, uptimeSec }`） |
| `GET /api/profiles` | 返回已配置的 Agent Profile 列表及当前进程运行状态 |
| `POST /api/profiles/:id/start` | 启动（或复用）指定 Profile 的 ACP 子进程 |
| `POST /api/profiles/:id/stop` | 停稳式关闭指定 Profile 子进程（cancel → drain → SIGTERM） |
| `POST /api/profiles/:id/rpc` | 接收一条标准 ACP JSON-RPC 2.0 消息（客户端请求、通知、或对 `request_permission` 的响应），写入对应子进程 `stdin`，立即返回 `202 Accepted` |
| `GET /api/profiles/:id/events` | 标准 SSE（`text/event-stream`），支持 `Last-Event-ID` 断点补发：<br>• `event: acp` + `id: <seq>` + `data: <JSON-RPC 2.0 原文>`<br>• `event: diag` + `data: {"stream":"stderr"\|"lifecycle","text":"...","ts":...}`<br>• 每 15s 发送注释心跳 `: keepalive\n\n` 防止 SSH 隧道静默超时 |

### 扩展侧与 `@agentclientprotocol/sdk` 的无缝对接

`ClientSideConnection` 仅依赖 Web 标准的 `ReadableStream / WritableStream`：
- **`writable`**：每次 `write(msg)` 调用 `fetch(baseUrl + '/api/profiles/' + id + '/rpc', { method: 'POST', headers: { Authorization, 'Content-Type': 'application/json' }, body: JSON.stringify(msg) })`。
- **`readable`**：用 `fetch(baseUrl + '/api/profiles/' + id + '/events', { headers: { Authorization, 'Last-Event-ID': lastSeq } })` 消费 SSE 字节流，解析 `event: acp` 的 `data:` JSON 并 `controller.enqueue(msg)`；遇到断线自动指数退避重连并带上次收到的 `Last-Event-ID`。

> **为何用 `fetch` 消费 SSE 而不用浏览器原生 `EventSource`？**
> 原生 `EventSource` 无法自定义 `Authorization: Bearer <token>` 请求头；用 `fetch` + `ReadableStream` 读取 SSE 既能带标准 Header（无需把 Token 放 URL），又天然受 CORS 预检保护，彻底防本机恶意网页跨站劫持。

---

## 5. Chrome MV3 扩展极简清单

```json
{
  "manifest_version": 3,
  "name": "Browser ACP Client",
  "version": "0.1.0",
  "permissions": ["storage"],
  "host_permissions": ["http://127.0.0.1/*", "http://localhost/*"],
  "background": { "service_worker": "background.js", "type": "module" },
  "action": { "default_title": "Open ACP Client" }
}
```

- `background.js` 仅约 15 行：监听 `chrome.action.onClicked`，若已有扩展 Tab 则聚焦，否则 `chrome.tabs.create({ url: chrome.runtime.getURL('index.html') })`。
- `index.html` 是完整的全屏独立页：
  - **插件内置配置抽屉**（存 `chrome.storage.local`）：Bridge 地址（默认 `http://127.0.0.1:8787`）、Token、SSH 隧道命令一键复制、Agent Profile 选择、工作区 `cwd`。
  - **主界面**：左侧会话列表 + 中间流式对话/Thought/Tool Call/审批卡片 + 顶部模型与思考强度选择器 + 底部 `stderr` 诊断抽屉。

---

## 6. 本机 SSH 端口映射建议命令

```bash
ssh -N \
  -o ServerAliveInterval=15 \
  -o ServerAliveCountMax=3 \
  -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:8787:127.0.0.1:8787 \
  user@your-vps
```

---

## 7. 实施路线图

- **M1（最小闭环）**：实现 `packages/bridge`（纯 HTTP + SSE + Token + `dsh`/`opencode` Profile）+ `packages/extension`（独立 Tab + 配置页 + `initialize`/`session/new`/`session/prompt`/`session/cancel`/`request_permission`），先用本机 `dsh --profile acp` 实测跑通。
- **M2（多会话与配置）**：`session/list` / `session/resume` / `session/close`、`session/set_config_option`（模型与思考强度）、IndexedDB 消息持久化、断线 `Last-Event-ID` 补帧。
- **M3（渲染与体验打磨）**：Thought 折叠块、Tool Call 参数/输出与 Diff 高亮、上下文用量条、`stderr` 诊断面板、多配置集（支持在插件里切换多台 VPS 映射端口，如 `8787` / `8788`）。
