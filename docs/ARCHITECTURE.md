# `browser-acp-client` 架构方案

本文档给出一个**基于 Chrome 浏览器、远程驱动 VPS 上 ACP（Agent Client Protocol）服务**的完整工程方案，综合参考了 **Zed**、**OpenCode (`opencode acp`)** 和 **DeepSeek Harness (`dsh` `0.3.0-rc.2`)** 的实际设计。

---

## 1. 背景与核心约束

ACP（Agent Client Protocol）是一个基于 **JSON-RPC 2.0 + NDJSON over `stdio`** 的开放协议：

- 客户端（如 Zed、JetBrains）负责启动 Agent 子进程，并与其通过 `stdin` / `stdout` 双向通信。
- 浏览器（Chrome）受沙箱限制，**不能直接 `spawn` 进程、不能使用 `stdio` 管道、也不能直接发起原始 SSH 连接**。
- 浏览器在 `https://` 页面下受混合内容策略限制，只能连接加密的 **`wss://`**。
- ACP Agent 通常具备**读写文件、执行 Shell 命令、挂载 MCP 服务器**等高权限能力，绝不能裸露在公网无鉴权端口上。

因此必须引入一个跑在 VPS 上的极薄桥接层（**ACP Bridge**），把浏览器与 Agent 解耦为**三层架构**。

---

## 2. 总体架构

```mermaid
flowchart LR
    subgraph Chrome["Chrome 客户端"]
        UI["Web App / PWA (V1)\n& MV3 Side Panel (V2)"]
        Core["packages/acp-core\n(@agentclientprotocol/sdk + WS Stream)"]
        UI <--> Core
    end

    subgraph Network["安全传输层"]
        TLS["Caddy / Nginx / Cloudflare Tunnel\n或 Tailscale (wss://)"]
    end

    subgraph VPS["远程 VPS (127.0.0.1)"]
        Bridge["packages/bridge\nNode.js 24 + ws + Auth + Process Manager"]
        Stderr["stderr 日志采集\n独立诊断通道"]
        subgraph Agents["ACP Agent 子进程 (stdio NDJSON)"]
            DSH["dsh --profile acp"]
            OC["opencode acp"]
            Other["其他标准 ACP Agent"]
        end
        Bridge <-->|stdin/stdout| DSH
        Bridge <-->|stdin/stdout| OC
        Bridge <-->|stdin/stdout| Other
        DSH -.stderr.-> Stderr
        OC -.stderr.-> Stderr
    end

    Core <-->|"WSS (JSON-RPC 2.0\n+ 控制帧)"| TLS
    TLS <--> Bridge
```

### 核心分层职责

| 层 | 包路径 | 技术选型 | 职责 |
|---|---|---|---|
| **协议内核层** | `packages/acp-core` | TypeScript + `@agentclientprotocol/sdk` | 浏览器端 `WebSocket ↔ ReadableStream/WritableStream` 适配器、能力协商缓存、会话状态机、`session/update` 归约器、权限审批队列、Agent 差异适配 |
| **VPS 桥接层** | `packages/bridge` | Node.js 24 + `ws` + `zod` | 鉴权与 Origin 校验、`Agent Profile` 注册表、子进程生命周期管理、心跳与断线重连缓冲、`cwd` 工作区白名单、`stderr` 隔离转发、优雅停机 |
| **浏览器 UI 层** | `packages/web` | React + Vite + Tailwind + Zustand | 多 Agent 连接管理、会话列表/恢复、流式消息/Thought/Tool Call/Diff 渲染、模型与思考强度选择器、权限审批弹窗、上下文用量条 |
| **Chrome 扩展外壳（V2）** | `packages/extension` | Chrome Manifest V3 Side Panel | 复用 `packages/web` 与 `acp-core`，补充 Side Panel 停靠、抓取当前网页选区/URL/报错信息、浏览器通知 |

> **为什么推荐「V1 Web App (PWA) → V2 Chrome MV3 Side Panel」？**
> - Web App 开发调试周期最短，不依赖反复重载插件，同时天然支持桌面/移动端 Chrome PWA 安装。
> - `acp-core` 和 UI 组件与运行外壳解耦后，V2 仅需增加几十行 MV3 manifest + background/content script 桥接，就能把当前 Chrome 标签页内容作为上下文喂给 VPS Agent。

---

## 3. 三家参考实现的对比与借鉴

| 维度 | **Zed**（标杆 Client） | **OpenCode**（`opencode acp`） | **DSH**（`dsh --profile acp`, v0.3.0-rc.2） | **`browser-acp-client` 借鉴点** |
|---|---|---|---|---|
| **协议版本 / SDK** | ACP 发起方，完整交互式客户端 | 原生 ACP stdio Server | `@agentclientprotocol/sdk@1.4.0`，标准 ACP v1（自动化优先） | 直接使用官方 `@agentclientprotocol/sdk`，不手搓协议类型 |
| **进程模型** | 按 `agent_servers` 配置拉起本地子进程 | 每次启动私有实例，不占公网端口 | 单进程多会话，独立作用域与持久化 | Bridge 用类 `agent_servers` 的 Profile 配置支持 `dsh` / `opencode` 切换 |
| **会话管理** | 多线程 + `session/load` 历史回放 | 独立会话上下文 | `session/new`、`session/list`、`session/resume`、`session/close`（**无 `session/load` 回放**） | UI 必须按 `initialize` 协商结果动态决定使用 `load`、`resume` 还是新建 |
| **配置与模型切换** | 模型 / 模式选择器 | 支持配置路由 | `session/set_config_option` 实时下发 `model` / `reasoning_effort` | 顶部工具栏直接渲染后端公布的 `configOptions`，不写死模型列表 |
| **回调能力** | 支持 `fs/*`、`terminal/*`、`session/request_permission` | 支持工具执行与权限 | **仅 `session/request_permission`**；刻意省略 `fs/*`、`terminal/*`、`mode`、计划视图 | 远程 VPS 模式下默认将文件与命令执行留在 VPS，浏览器侧重点做好**权限审批 UI**；`fs/*`/`terminal/*` 仅作可选能力 |
| **流式与并发** | 实时增量渲染 | NDJSON 行流 | 每会话**单 prompt 槽位**、**串行更新链**、**停稳式清理** | 客户端按 `sessionId` 维护严格串行 reducer 和显式状态机，防止断线/取消竞态 |
| **日志隔离** | 独立日志视图 | `stdout` 仅承载协议 | 文档明确要求 `stdout` 只走协议流，日志远离 `stdout` | Bridge 严格分离 `stdout`（协议帧）与 `stderr`（独立诊断事件流，前端折叠查看） |

### 必须注意的 `dsh-acp` 与 `opencode acp` 实操差异

1. **`session/resume` vs `session/load`**：`dsh-acp` 支持 `session/list` / `session/resume`（恢复状态但不回放旧消息记录），客户端需要本地 IndexedDB 做 UI 消息历史缓存，并与远端 `sessionId` 绑定；而支持 `session/load` 的 Agent 则可直接以远端回放为准。
2. **权限审批超时与断连语义**：当浏览器标签页切后台或网络抖动时，挂起的 `session/request_permission` 不能永久卡死，Bridge 需支持「断线保留 N 分钟等待重连」或「超时自动拒绝/由用户策略决定」。
3. **无呈现层冗余字段**：`dsh-acp` 只发送标准语义更新（committed assistant / thought / tool lifecycle / config / usage），不包含私有卡片字段。因此前端必须针对标准 ACP v1 的块类型做到足够好看、清晰。

---

## 4. 关键协议流程与扩展设计

### 4.1 标准会话时序

```mermaid
sequenceDiagram
    participant B as Chrome (acp-core)
    participant G as VPS Bridge (wss://)
    participant A as ACP Agent (stdio)

    B->>G: WS Connect + Bearer Token / Ticket
    G-->>B: bridge.ready (availableProfiles, serverVersion)
    B->>G: bridge.attach { profileId: "dsh" | "opencode", cwd }
    G->>A: spawn(command, args, { cwd, stdio: pipe })
    B->>A: initialize { protocolVersion, clientCapabilities }
    A-->>B: initializeResult (agentCapabilities, authMethods)
    B->>A: session/new 或 session/resume { cwd, mcpServers }
    A-->>B: sessionId + configOptions (model, reasoning_effort)
    B->>A: session/prompt { sessionId, prompt: [...] }
    loop 流式执行
        A-->>B: session/update (thought / message / tool_call / usage)
        opt 需要人工审批
            A->>B: session/request_permission { options }
            B-->>A: { outcome: allow_once | reject_once | ... }
        end
    end
    A-->>B: prompt result (stopReason)
```

### 4.2 Bridge 控制信道与 ACP 信道复用

为了让 JSON-RPC 2.0 保持纯净、不与桥接控制混杂，WebSocket 顶层采用轻包装帧（也可选择在标准 JSON-RPC 上用 `_bridge/*` 扩展方法）：

```ts
// 推荐：信封帧（清晰隔离，零污染原生 ACP JSON-RPC payload）
type WireFrame =
  | { ch: 'acp'; profileKey: string; seq: number; msg: unknown }         // 标准 ACP JSON-RPC 2.0
  | { ch: 'ctrl'; type: 'attach' | 'detach' | 'list_profiles' | 'ping' | 'pong' | 'resume_ack'; payload?: unknown }
  | { ch: 'diag'; profileKey: string; stream: 'stderr' | 'lifecycle'; text: string; ts: number };
```

**关键好处：**
- `acp` 通道原汁原味透传标准 JSON-RPC 2.0 消息，可无缝接入 `@agentclientprotocol/sdk`。
- `seq` 序号配合 Bridge 端内存 **Ring Buffer**（如最近 500 条/会话），网络闪断重连时发 `resume_ack { lastSeq }` 即可零丢失补发流式输出。
- `diag` 通道把 Agent 的 `stderr`、启动失败、退出码实时推到浏览器「诊断抽屉」，排错体验极佳。

### 4.3 浏览器端客户端状态机

```text
disconnected
   └─ connect() ──► connecting
                      └─ bridge.ready ──► initializing
                                            └─ initialize ok ──► ready
                                                                  ├─ prompt() ──► streaming
                                                                  │                  ├─ request_permission ──► awaiting_permission
                                                                  │                  └─ result / cancel ──► ready
                                                                  └─ ws close ──► reconnecting ──► ready (replay missed seq)
```

---

## 5. VPS 部署与安全模型

由于远程 Agent 能在 VPS 上执行代码和读写文件，安全是第一优先级：

1. **网络暴露（强烈推荐二选一）**：
   - **最佳（零公网暴露）**：VPS 与本机通过 **Tailscale / WireGuard** 组私网，Bridge 绑定 Tailscale IP + HTTPS（`tailscale serve` 自动签发 TLS，满足浏览器 `wss://` 要求）。
   - **公网模式**：Bridge 仅监听 `127.0.0.1:PORT`，前置 **Caddy / Nginx** 或 **Cloudflare Tunnel** 提供 TLS + 访问控制。
2. **认证机制**：
   - 浏览器 WebSocket API **无法自定义 HTTP `Authorization` Header**。
   - 推荐流程：`POST /api/auth/ticket`（Bearer Token / Cookie / Passkey 交换一次性短效 Ticket，TTL 30s）→ `wss://host/ws?ticket=...` 升级握手；**禁止把长期 API Token 放进 URL query string**（防止进入 Nginx 访问日志）。
3. **Origin 与 CSP 校验**：
   - Bridge 启动配置显式 `ALLOWED_ORIGINS` 白名单（例如你的 PWA 域名和 `chrome-extension://<id>`），严格拒绝未知 Origin 的 WS 握手。
4. **工作区与权限护栏**：
   - Bridge 端维护 `ALLOWED_CWDS` 白名单目录，`session/new` 与 `session/resume` 传入的 `cwd` 必须经 `realpath` 校验落入白名单，防止路径穿越。
   - 默认启用 **人工审批模式**（`session/request_permission` 弹卡片），不默认自动放行危险操作；支持「本次允许 / 拒绝 / 本会话允许某只读工具」策略。
5. **进程生命周期与防僵尸**：
   - 每个 `Agent` 实例绑定独立进程组；客户端长时间离线（超过宽限期 `graceSeconds`，默认 10 分钟）或调用 `session/close` 时，按 **取消 → drain → SIGTERM → SIGKILL** 顺序停稳清理。
   - 对单连接做速率限制与并发会话数上限（如默认 `maxActiveProcesses = 4`）。

---

## 6. VPS Agent Profile 配置示例

参考 Zed 的 `agent_servers` 设计，Bridge 使用简洁的 YAML/JSON 配置：

```json
{
  "listen": "127.0.0.1:8787",
  "allowedOrigins": ["https://acp.example.com", "http://localhost:5173"],
  "allowedCwds": ["/home/yser/Projects"],
  "sessionGraceSeconds": 600,
  "maxActiveProcesses": 4,
  "profiles": {
    "dsh": {
      "label": "DeepSeek Harness (dsh)",
      "command": "dsh",
      "args": ["--profile", "acp"],
      "envPassThrough": ["PATH", "HOME"]
    },
    "opencode": {
      "label": "OpenCode",
      "command": "opencode",
      "args": ["acp"],
      "envPassThrough": ["PATH", "HOME"]
    }
  }
}
```

---

## 7. 建议的技术栈与分阶段落地计划

### 技术栈
- **包管理**：`pnpm` workspace（本机已安装 `node v24.23.0` + `pnpm 12.25.1`）
- **协议与后端**：TypeScript、`@agentclientprotocol/sdk`、`ws`、`zod`、`fastify`（用于 `/api/health`、`/api/auth/ticket`、静态托管 PWA）
- **前端**：React 19 + Vite + TypeScript + Tailwind CSS + Zustand + IndexedDB（本地会话记录缓存）+ `react-markdown` / `shiki`

### 里程碑

| 阶段 | 目标 | 验收标准 |
|---|---|---|
| **M1: 最小闭环（MVP）** | `bridge` + `acp-core` + `web` 单页面 | Chrome 能连上本地/VPS 的 `dsh --profile acp`，完成 `initialize` → `session/new` → 流式对话 → `session/cancel` → `request_permission` 审批 |
| **M2: 多 Agent 与健壮性** | Profile 切换、会话持久化与断线续传 | 可在 `dsh` 与 `opencode` 之间切换；支持 `session/list` / `session/resume` / `session/close`、`model`/`reasoning_effort` 动态切换；WS 断线 5s 内自动重连并补齐 `seq` 漏帧 |
| **M3: 体验增强** | 丰富渲染与诊断 | 完整渲染 Thought 折叠块、Tool Call 状态与参数/输出、Diff 视图、上下文用量进度条、stderr 诊断抽屉、IndexedDB 消息历史 |
| **M4: Chrome 扩展（Side Panel）** | `packages/extension` (MV3) | Chrome 侧边栏常驻；一键提取当前标签页标题/URL/选中文本/复制的报错注入提示词；审批与完成时弹出 Chrome 桌面通知 |

---

## 8. 下一步待确认的决策

开工写代码前，建议先拍板 3 个问题：

1. **首版形态**：直接按 **Web App / PWA（V1）→ MV3 扩展（V2）** 推进，还是你要一步到位先跑通 **Chrome Side Panel 扩展**？
2. **VPS 接入方式**：VPS 打算走 **Tailscale 私网**，还是 **公网域名 + Caddy/Nginx/Cloudflare Tunnel (`wss://`)**？
3. **默认调试靶机**：先在本机用已安装的 **`dsh --profile acp`（`0.3.0-rc.2`）** 把 Bridge + 客户端闭环跑通，再部署到 VPS，是否合适？
