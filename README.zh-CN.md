# Ensem (`ensem`)

[English](README.md) | **简体中文**

> **公开预览版（`v0.1.0-preview.1`）** · 当前支持 macOS 源码构建运行。后续规划见 [规划路线图](docs/ROADMAP.zh-CN.md)，使用前请先阅读 [兼容性与合规说明](#兼容性与合规说明)。

**Ensem** 是一款面向 macOS 的本地优先、零侵入多 Agent 协作开发工作台。

它不是让单个模型无约束地直接改写你的工作目录，而是把你本机已安装并登录的多家 AI 编程 CLI（**Claude Code**、**Codex**，以及可选的 **Antigravity** / **DeepSeek Harness**）组织成一支纪律严明的小型工程团队：

1. **只读开会与群聊孵化**：在项目只读沙箱（或无目录多 Agent 群聊室）里定方案、做同行异议审阅并过设计门禁，拆出带验收标准的子需求。
2. **外置 Worktree 隔离编码**：每个子需求在 `~/Library/Application Support/Ensem/worktrees/...` 的独立 Git Worktree 中实现，**绝不切换或污染你当前检出的分支与未提交改动**。
3. **本地验证闸门 + 跨模型异构审阅**：在 macOS Seatbelt 沙箱中跑 `--setup` / `--check` 校验，再强制由**不同底层模型家族**完成审阅与（可选）挑刺，杜绝同模型“自己审自己”。
4. **两级分支交付与人工把关**：通过验证的需求原子合入 `ensem/work`，由你在统一收件箱或终端确认候选树后，经独立预演校验再交付进目标分支。

---

## 核心设计（零侵入保障）

- **不改任何 CLI 全局配置**：直接复用本机已登录的 `claude`、`codex`（及可选 `agy`、`dsh`），通过按次命令行参数指定模型、推理档位与沙箱权限；无头运行自动屏蔽外部 Hook 与 CLI 自动更新阻塞。
- **不污染目标仓库**：不在你的项目里写 `.ensem/` 配置文件，不改 `.git/config`；项目本地的 `.env` / `.env.local`（或 `.worktreeinclude` 声明文件）会自动安全桥接到 Worktree，且严格剔除出 Git 快照。
- **验证闸门权限隔离（macOS Seatbelt）**：`--setup` / `--check` 在 `sandbox-exec` 下仅允许写入当前 Worktree、临时目录与重定向的工具链缓存目录（`GOCACHE` / `COREPACK_HOME` / `UV_CACHE_DIR` / `XDG_CACHE_HOME`），默认禁止写入 `.git` 与主仓、禁止出站网络、禁止读取 `~/.ssh`、`~/.aws`、`~/.gnupg` 与各 CLI 凭据目录。
- **守护进程 + CLI + 桌面端解耦**：单一本地 TypeScript 后台进程（内置 `node:sqlite` + 绑定 `127.0.0.1` 的鉴权 WebSocket JSON-RPC）同时服务 `ensem` CLI 与 Electron + React 桌面工作台；关闭窗口后后台任务照常推进。
- **零原生 C++/Rust 依赖**：纯 Node 26 TypeScript 运行（内置 `node:sqlite` + 原生类型擦除），所有子进程严格通过参数数组调用。

---

## 系统架构

```mermaid
flowchart LR
  UI["Electron + React 桌面端"] -- "WebSocket JSON-RPC (127.0.0.1)" --> D["本地守护进程"]
  CLI["ensem 命令行"] -- "WebSocket JSON-RPC" --> D
  D --> O["编排器 & 群聊孵化引擎"]
  O --> R["AgentRunner（结构化 JSON）"]
  R --> C1["claude -p"]
  R --> C2["codex exec"]
  R --> C3["agy / dsh（可选）"]
  O --> W["外置 Git Worktree + Seatbelt 闸门"]
  D --> S[("node:sqlite")]
```

---

## 环境要求

- **macOS**（当前主要支持平台）
- **Node.js `>= 26`**（内置 `node:sqlite` 与原生 `.ts` 执行）
- **pnpm `11.x`**（`pnpm@11.28.5`）
- **Git `>= 2.38`**
- 本机至少安装并登录 **2 个不同底层模型**对应的 CLI（满足写审异构分离），例如：
  - **Claude Code**（`claude`）：`claude auth login`
  - **Codex CLI**（`codex`）：`codex login status`
  - 可选高级通道：`agy`（Antigravity CLI）、`dsh`（DeepSeek Harness）

---

## 快速开始

### 1. 克隆并安装依赖

```bash
git clone https://github.com/VGhostHunter/Ensem.git
cd Ensem
pnpm install
```

### 2. 检查本机可用模型与通道状态

```bash
pnpm ensem models
```

命令会探测本机各 CLI 通道状态并展示 `[UP]`、`[DOWN(not_installed)]`、`[DOWN(not_logged_in)]` 或 `[COOLDOWN(...s)]`。

> 可选：执行一次 `pnpm --dir core link --global` 后，即可在任意目录直接使用 `ensem` 命令。

### 3. 启动桌面工作台

```bash
pnpm --filter @ensem/app build
pnpm --filter @ensem/app start
```

桌面端与 CLI 共用同一数据目录（通过 `ENSEM_DATA_DIR` 指定，默认 `~/Library/Application Support/Ensem`）及同一后台进程。

### 4. 或直接使用命令行

```bash
# 接入已有 Git 仓库
pnpm ensem project add /path/to/your-repo \
  --name my-app \
  --setup "pnpm install --prefer-offline" \
  --check "pnpm test"

# 提交需求（讨论 → 拆单 → 编码 → 过闸 → 异构审阅 → 合入 ensem/work）
pnpm ensem run "新增深色模式切换并持久化用户偏好"

# 查看待处理提问、审批与阻塞升级项
pnpm ensem inbox --list

# 查看调用指标与审阅报告
pnpm ensem report

# 审批并交付 ensem/work 到目标分支
pnpm ensem deliver main --request-approval
```

---

## 常用命令速查

```text
ensem project add <dir> [--name <n>] [--models a,b,c] [--main <m>] [--setup "<cmd>"] [--check "<cmd>"] [--budget <n>] [--allow-init]
ensem project use <nameOrId>
ensem project pause <nameOrId>
ensem project list
ensem run [--fast] [--title "<t>"] [--strict-critic] [--request-id <id>] "<requirement>"
ensem resume [--request-id <id>]
ensem runs get|wait <runId>
ensem daemon status|stop
ensem daemon keep-awake [on|off]
ensem inbox [--thread <threadId>] [--list] [--json] [--answer <itemId> <value> | --submit-draft <itemId> | --assign-writer <itemId> <modelId>]
ensem deliver [branch] [--yes | --request-approval | --approval <itemId>]
ensem report [requirementId]
ensem models
```

---

## 自定义模型档案（`models.json`）

Ensem 支持自动发现本机各通道模型，也可以在 `~/Library/Application Support/Ensem/models.json`（或 `<ENSEM_DATA_DIR>/models.json`）中自定义档案：

```json
[
  {
    "id": "claude-opus",
    "channel": "claude",
    "model": "claude-opus-4-6",
    "reasoningEffort": "high",
    "strengths": ["design", "review", "architecture"],
    "costTier": 3,
    "speedTier": 2
  },
  {
    "id": "gpt-codex",
    "channel": "codex",
    "model": "gpt-5.3-codex",
    "reasoningEffort": "medium",
    "strengths": ["code", "refactor", "test"],
    "costTier": 2,
    "speedTier": 2
  }
]
```

- `claude`、`codex` 与 `agy` 均支持可选 `reasoningEffort`（`low` | `medium` | `high` | `xhigh`）。
- `dsh` 支持可选 `provider` 字段，用于路由至你本机 `dsh` profile 中配置的自定义提供商。

---

## 本地开发与验证

```bash
pnpm lint                    # oxlint（严格模式，零警告）
pnpm typecheck               # 全工作区 TypeScript 严格检查
pnpm test                    # Vitest 单元测试（使用 FakeRunner，不调真实 CLI）
pnpm --filter @ensem/app build
```

更多信息请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)、[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)、[SECURITY.md](SECURITY.md)、[CHANGELOG.md](CHANGELOG.md) 与 [规划路线图](docs/ROADMAP.zh-CN.md)。

---

## 兼容性与合规说明

Ensem 驱动的是**你自己机器上已安装并登录**的 AI 编程 CLI。无头运行时它会屏蔽外部 Hook 与自动更新提示，以保证后台任务静默、非交互地执行。

这类行为可能与各家 CLI 厂商的服务条款存在冲突。使用前请自行阅读并遵守对应条款，由此产生的后果由使用者自行承担。Ensem 与 Anthropic、OpenAI、Google、DeepSeek 均无隶属、背书或支持关系。

---

## 开源协议

[MIT](LICENSE) © 2026 VGhostHunter

内置字体协议：Inter（[OFL 1.1](app/public/fonts/Inter-OFL.txt)）。
