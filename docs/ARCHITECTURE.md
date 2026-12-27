# `browser-acp-client` 架构方案（直开 `http://127.0.0.1:8787` + 纯 HTTP + SSH 端口映射）

本文档定义 `browser-acp-client` 的最终极简架构：**不需要装任何 Chrome 插件、不需要 WebSocket、不需要域名/证书**——VPS 上跑一个监听 `127.0.0.1:8787` 的单进程 Node.js 服务，本机通过 SSH 端口映射后，直接在 Chrome 标签页打开 **`http://127.0.0.1:8787`** 即可远程使用 VPS 上的 `dsh --profile acp`、`opencode acp` 等标准 ACP Agent。

---

## 1. 设计原则

1. **浏览器零插件直开**：打开 Chrome 输入 `http://127.0.0.1:8787` 即可用（多台 VPS 映射不同端口如 `8787`、`8788`，天然按 Tab 隔离）。
2. **纯 HTTP（POST + SSE），无 WebSocket**：上行 `POST /api/profiles/:id/rpc`（返回 `202`），下行 `GET /api/profiles/:id/events`（SSE + `Last-Event-ID` 断点补帧），`curl` 和 Chrome DevTools Network 直接可调。
3. **VPS 零公网暴露**：只监听 `127.0.0.1:8787`，全部流量走 OpenSSH 加密隧道。
4. **标准 ACP v1（`@agentclientprotocol/sdk`）**：前端直接用官方 `ClientSideConnection`，按 `initialize` 能力协商动态适配 `dsh`、`opencode` 等 Agent，不写死模型名或私有字段。

---

## 2. 总体架构

```mermaid
flowchart LR
    subgraph Local["本机"]
        Tab["Chrome 独立标签页\nhttp://127.0.0.1:8787\n(配置 + 会话 + 对话 + 审批 + 诊断)"]
        SSH["SSH 端口映射\nssh -N -L 127.0.0.1:8787:127.0.0.1:8787 user@vps"]
        Tab <-->|"同源纯 HTTP:\nGET / (UI)\nPOST /api/profiles/:id/rpc\nGET  /api/profiles/:id/events (SSE)"| SSH
    end

    subgraph VPS["远程 VPS (仅监听 127.0.0.1:8787)"]
        Srv["browser-acp server\nNode.js 24 (node:http)\n静态托管 web/dist + Auth + Profile 管理 + Ring Buffer"]
        subgraph Agents["ACP Agent 子进程 (stdio NDJSON)"]
            DSH["dsh --profile acp"]
            OC["opencode acp"]
        end
        Srv <-->|"stdin / stdout (NDJSON)"| DSH
        Srv <-->|"stdin / stdout (NDJSON)"| OC
    end

    SSH <-->|"SSH 加密隧道"| Srv
```

### 仅 2 个目录，单命令启动

| 目录 | 技术选型 | 职责 |
|---|---|---|
| `server/` | Node.js 24 (`node:http`) + TypeScript + `zod` | 监听 `127.0.0.1:8787`；托管 `web/dist` 静态文件；Bearer Token + 同源 `Origin` 校验；管理 Agent Profile 子进程；`POST /rpc` 写 `stdin`、`GET /events` (SSE) 推 `stdout` 与 `stderr`；Ring Buffer 支持 `Last-Event-ID` 补帧；`ALLOWED_CWDS` 白名单校验 |
| `web/` | React + Vite + TypeScript + Tailwind + `@agentclientprotocol/sdk` | 浏览器直接访问的页面；配置存 `localStorage`（Token、默认 Profile、常用 `cwd`）；将 `POST /rpc` + `fetch SSE` 封装为标准 Web `Stream` 喂给官方 `ClientSideConnection`；会话管理、流式对话、Thought、Tool Call、模型切换、权限审批、诊断抽屉、IndexedDB 本地消息缓存 |

---

## 3. 参考实现的取舍（Zed / OpenCode / DSH）

| 维度 | **Zed** | **OpenCode (`opencode acp`)** | **DSH (`dsh --profile acp`, 0.3.0-rc.2)** | **本仓库做法** |
|---|---|---|---|---|
| **协议接入** | 标杆 ACP Client | 原生 stdio ACP Server | `@agentclientprotocol/sdk@1.4.0` 标准 ACP v1 | 前端直接用 `@agentclientprotocol/sdk` 的 `ClientSideConnection`，只替换底层 Stream 为 HTTP+SSE |
| **多 Agent 切换** | `agent_servers` 配置 | 独立会话进程 | 单进程多会话 | 服务端配置文件统一管理 `dsh` / `opencode` / 自定义命令 Profile |
| **会话恢复** | `session/load` 回放 | 独立会话 | `session/list` + `session/resume` + `session/close`（**无 `session/load` 回放**） | 按 `initialize` 能力动态适配；前端用 IndexedDB 缓存消息记录，避免 `dsh` resume 后页面无历史 |
| **模型与推理配置** | 下拉切换 | 支持路由 | `session/set_config_option`（`model` / `reasoning_effort`） | 工具栏动态渲染服务端返回的 `configOptions` |
| **权限与工具** | `fs/*` + `terminal/*` + `request_permission` | 工具 + 权限 | 仅 `session/request_permission` | 所有文件/命令均在 VPS 执行；页面重点做好 `session/request_permission` 交互审批卡片 |
| **日志隔离** | 独立日志 | 纯净 `stdout` | `stdout` 仅走协议流，`stderr` 走日志 | 服务端将 `stderr` 单独作为 SSE `event: diag` 推给前端诊断抽屉 |

---

## 4. 纯 HTTP 接口约定

监听 `127.0.0.1:8787`；除 `GET /`（静态页）和 `GET /api/health` 外，全部 `/api/*` 要求携带 `Authorization: Bearer <token>`，并拒绝非同源 `Origin`（彻底防本机其他网页跨站调用）：

| 方法与路径 | 说明 |
|---|---|
| `GET /` 及静态资源 | 托管编译后的前端页面（`web/dist`） |
| `GET /api/health` | 连通性检查 `{ ok: true, version, uptimeSec }` |
| `GET /api/profiles` | 返回可用 Agent Profile 列表及运行状态 |
| `POST /api/profiles/:id/start` | 启动（或复用）指定 Profile 的 ACP 子进程 |
| `POST /api/profiles/:id/stop` | 停稳式关闭指定 Profile 子进程 |
| `POST /api/profiles/:id/rpc` | 发送一条 ACP JSON-RPC 2.0 消息（客户端请求、通知、或权限审批响应）到子进程 `stdin`，立即返回 `202 Accepted` |
| `GET /api/profiles/:id/events` | 标准 SSE（`text/event-stream`），支持 `Last-Event-ID` 断点补发：<br>• `event: acp` + `id: <seq>` + `data: <JSON-RPC 2.0 原文>`<br>• `event: diag` + `data: {"stream":"stderr"\|"lifecycle","text":"...","ts":...}`<br>• 每 15s 注释心跳 `: keepalive\n\n` 保活 SSH 隧道 |

### 前端如何接入 `@agentclientprotocol/sdk`

用 `fetch` 消费 SSE（而不是原生 `EventSource`），从而可以带 `Authorization: Bearer <token>` Header：
- `writable`：`write(msg)` → `POST /api/profiles/:id/rpc`
- `readable`：`fetch('/api/profiles/' + id + '/events', { headers: { Authorization, 'Last-Event-ID': lastSeq } })` 解析 `event: acp` 行 → `controller.enqueue(msg)`；断线自动退避重连。

---

## 5. 本机使用方式

1. **VPS 启动服务**（首次启动自动生成 Token 打印到终端并写入 `~/.config/browser-acp-client/token`）：
   ```bash
   pnpm start
   ```
2. **本机建立 SSH 端口映射**：
   ```bash
   ssh -N \
     -o ServerAliveInterval=15 \
     -o ServerAliveCountMax=3 \
     -o ExitOnForwardFailure=yes \
     -L 127.0.0.1:8787:127.0.0.1:8787 \
     user@your-vps
   ```
3. **Chrome 直接打开**：`http://127.0.0.1:8787`，填入一次 Token（自动存 `localStorage`），选 `dsh` 或 `opencode` 即可开始对话。

---

## 6. 实施路线图

- **M1（最小闭环）**：`server/`（纯 HTTP + SSE + Token + `dsh`/`opencode` Profile）+ `web/`（连接配置 + `initialize`/`session/new`/`session/prompt`/`session/cancel`/`request_permission`），先用本机 `dsh --profile acp` 实测跑通。
- **M2（多会话与配置）**：`session/list` / `session/resume` / `session/close`、`session/set_config_option`（模型与思考强度）、IndexedDB 消息历史、断线 `Last-Event-ID` 补帧。
- **M3（体验打磨）**：Thought 折叠块、Tool Call 参数/输出与 Diff 高亮、上下文用量条、`stderr` 诊断面板。
