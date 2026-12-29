# dsh-plugin-acp-bridge

DeepSeek Harness (`dsh`) 官方规范组合包插件（`dsh.bundle`）：安装后即可在 `dsh`（`web` / `headless` / `acp` 等任意 profile）中，通过本机或 SSH 端口映射的 **`acp-bridge-server`** 直接访问本机已登录的 **Codex / Antigravity (`agy`) / Gemini CLI (`gemini`) / Claude Code (`claude`) / Devin / Cursor** 等本地 ACP CLI 代理。

## 为什么通过 `acp-bridge-server` 接入？

- **直接复用本机登录态**：`acp-bridge-server` 继承本机 `~/.codex`、`~/.gemini/antigravity-cli`、`~/.gemini`、Claude Code、`devin auth login`、Cursor CLI 登录态及增强 `PATH`，不受 `dsh` 子进程环境变量清理与沙箱限制。
- **纯 HTTP + SSE 通道**：默认直连 `http://127.0.0.1:12345`，自动读取 `ACP_BRIDGE_TOKEN` 或 `~/.config/acp-bridge-server/token`，同样支持跨机 SSH 隧道映射。
- **双形态能力**：
  1. **原生 `dsh` 子代理（`ctx.subagents` + `@deepseek-ai/dsh-tool-subagent`）**：默认提供 `acp_codex`、`acp_agy`、`acp_gemini`、`acp_claude`、`acp_devin`、`acp_cursor` 6 个原生异步子代理工具，支持并行派发、UI 子代理状态卡片、自动回传结果与中断取消。遵循 DSH 异步子代理契约（`approvalPolicy: 'never'` 且父回合结束后 `turnOpen === false`），在 `workspace-write` 模式下异步子代理默认 fail-closed 为只读，仅在 `danger-full-access` 下执行免审批写入。
  2. **通用桥接工具**：提供 `acp_bridge_list_agents`（健康检查、列出本机可用登录代理、实时 ACP `initialize` 探测）与 `acp_bridge_delegate`（同步回合内执行，按需指定 `provider`、`readonly`、`model`、`cwd`、`timeout_ms` 委派任意已配置代理，并在 `workspace-write` 下支持跨 `web`/`headless`/`acp` profile 的交互式权限审批）。

## 安装步骤

### 1. 构建并启动 `acp-bridge-server`

在 `acp-bridge-server` 仓库根目录执行：

```bash
pnpm build
./service.sh start
```

### 2. 安装插件到 `dsh` Profile（以 `web` 为例）

方式 A：直接本地目录安装（推荐，开发/本机使用）：

```bash
dsh plugin --profile web add /home/yser/Projects/acp-bridge-server/dsh-plugin
```

方式 B：打包为 `.tgz` 后分发安装：

```bash
cd /home/yser/Projects/acp-bridge-server/dsh-plugin
pnpm pack
dsh plugin --profile web add ./dsh-plugin-acp-bridge-0.1.0.tgz
```

### 3. 验证配置加载

```bash
dsh --profile web --dump-config | grep -A 5 "acp-bridge"
```

卸载插件：

```bash
dsh plugin --profile web remove dsh-plugin-acp-bridge
```

## 默认注册的能力

### 1. 对话框模型选择器直选（`ctx.llm`：`acp-bridge` / `本地桥协议`）

安装后可直接在 `dsh` 对话框底部的模型选择器或输入 `/model` 中选择 **本地桥协议** 下的模型直接对话：
- `codex-acp`（Codex / `codex-acp`）
- `agy`（Antigravity CLI）
- `gemini`（Gemini CLI）
- `claude`（Claude Code）
- `devin`（Devin）
- `cursor`（Cursor Agent）
- 以及你在 `acp-bridge-server` 中启用的其它外部 CLI / 直连 API Provider

### 2. 原生子代理与桥接工具（`ctx.subagents` & `ctx.tools`）

| 类型 | 名称 | 目标代理 (`acp-bridge-server`) |
|---|---|---|
| 原生子代理工具 | `acp_codex` | `codex-acp` / `codex` |
| 原生子代理工具 | `acp_agy` | `agy` (`agy acp`) |
| 原生子代理工具 | `acp_gemini` | `gemini` (`gemini --acp`) |
| 原生子代理工具 | `acp_claude` | `claude` / `claude-code` (`claude-agent-acp`) |
| 原生子代理工具 | `acp_devin` | `devin` (`devin acp`) |
| 原生子代理工具 | `acp_cursor` | `cursor` (`agent acp`) |
| 发现与探测工具 | `acp_bridge_list_agents` | 查看所有已登录/可用代理与 ACP 握手探测 |
| 通用委派工具 | `acp_bridge_delegate` | 灵活调用任意代理并支持 `readonly`/`model`/`cwd` |

## 自定义配置

可在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 中按 `id: acp-bridge` 覆盖配置（例如改为只读模式或指向自定义端口/Token）：

```yaml
- id: acp-bridge
  name: dsh-plugin-acp-bridge
  config:
    baseUrl: http://127.0.0.1:12345
    tokenEnv: ACP_BRIDGE_TOKEN
    tokenFile: ~/.config/acp-bridge-server/token
    permission: allow # allow（可读写）或 reject（只读模式）
    timeoutMs: 300000
    providerPrefix: acp-bridge-
    # 若仅覆盖其他字段，可省略 agents 以直接继承默认值
    agents:
      - codex-acp
      - agy
      - gemini
      - claude
      - devin
      - cursor
    registerTools: true
```

如需单独关闭某个代理工具（例如暂未安装 Devin），可在 `cordis.patch.yml` 中按条目 `id` 禁用，或在 `dsh` Web 界面的「插件」页面直接开关：

```yaml
- id: tool-acp-bridge-devin
  disabled: true
```
