# browser-acp-client

基于 Chrome 浏览器的 **ACP (Agent Client Protocol)** 远程客户端方案与仓库，用于通过浏览器安全连接并驱动运行在远程 VPS 上的 ACP Agent 服务（如 `dsh --profile acp`、`opencode acp` 等）。

> 当前阶段：**仓库初始化与架构方案定稿**。详细设计见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

## 核心思路

Chrome 浏览器无法直接拉起本地子进程或使用 `stdio` / `ssh` 管道，因此采用 **「薄 Bridge + 共享 ACP Core + Chrome UI」** 分层架构：

```text
Chrome (Web App / PWA / MV3 Side Panel)
        │  wss:// (JSON-RPC 2.0 + Auth + Heartbeat + Seq Resume)
        ▼
VPS ACP Bridge (Node.js 24 + @agentclientprotocol/sdk + ws)
        │  NDJSON over stdio (stdout 仅协议流，stderr 走诊断通道)
        ▼
ACP Agent Profiles: dsh --profile acp | opencode acp | 其他标准 ACP Agent
```

## 参考实现取舍

- **Zed**（ACP 发起方 / 客户端标杆）：借鉴其**能力协商驱动 UI**、**细粒度权限审批弹窗**、**Tool Call / Thought / Diff 卡片化呈现**以及多 Agent 配置模型（类似 `agent_servers`）。
- **OpenCode (`opencode acp`)**：借鉴其**按会话私有实例、零公网端口冲突**和**纯净 stdout NDJSON** 的运行约束。
- **DeepSeek Harness (`dsh` `0.3.0-rc.2`)**：借鉴其基于 **`@agentclientprotocol/sdk`** 的标准 ACP v1 实践——**单连接多会话**、**每会话串行更新链**、**单会话单 prompt 槽位**、`session/list` / `session/resume` / `session/close` / `session/set_config_option`（动态下发 `model` / `reasoning_effort`）及**停稳式清理（quiescent close）**。

## 规划目录结构

```text
browser-acp-client/
├── docs/
│   └── ARCHITECTURE.md       # 完整架构方案、协议差异矩阵与安全设计
├── packages/
│   ├── acp-core/             # 共享协议内核：WebSocket↔Stream 适配、状态机、事件归约器
│   ├── bridge/               # VPS 端轻量 WebSocket ↔ stdio ACP 桥接服务
│   ├── web/                  # Chrome Web App / PWA（V1 主形态）
│   └── extension/            # Chrome MV3 Side Panel 扩展外壳（V2，复用 web & acp-core）
├── package.json              # pnpm workspace（MVP 确认后初始化）
└── README.md
```

## 分阶段路线图

- **Phase 1 — MVP 打通**：`bridge`（鉴权 + 进程托管 + `wss://`）+ `acp-core` + `web` 单会话聊天、流式输出、模型/思考强度切换、取消与权限审批。
- **Phase 2 — 多会话与稳定性**：`session/list` / `session/resume` / `session/close`、多 Agent Profile 切换（`dsh` ↔ `opencode`）、断线重连与 `seq` 事件补发、工具调用/Thought/Diff 渲染与上下文用量条。
- **Phase 3 — Chrome 深度集成**：MV3 Side Panel 侧边栏扩展、一键抓取当前标签页选区/DOM/控制台报错作为 `resource_link` 或文本上下文注入 `session/prompt`、桌面通知（等待权限审批 / 任务完成）。
