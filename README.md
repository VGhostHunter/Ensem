# Ensem (`ensem`)

**English** | [简体中文](README.zh-CN.md)

> **Public Preview (`v0.1.0-preview.1`)** · Build from source on macOS. See [Roadmap](docs/ROADMAP.md) for upcoming plans and [Compatibility & Compliance Notice](#compatibility--compliance-notice) before use.

**Ensem** is a local-first, zero-intrusion multi-agent engineering workbench for macOS.

Instead of letting a single model edit your working tree unchecked, Ensem coordinates multiple already-installed AI coding CLIs (**Claude Code**, **Codex**, and optional **Antigravity** / **DeepSeek Harness**) like a disciplined small engineering team:

1. **Discuss & incubate** in a read-only sandbox (or a directory-free multi-agent chat room) to produce a peer-reviewed design spec and implementation plan.
2. **Implement in isolation** inside external Git worktrees (`~/Library/Application Support/Ensem/worktrees/...`), leaving your checked-out branch and uncommitted files untouched.
3. **Verify & cross-review**: run local `--setup` / `--check` verification gates inside a macOS Seatbelt sandbox, then enforce **heterogeneous cross-model review** (and an optional devil's advocate critic) so a model family never reviews its own code.
4. **Deliver with human approval**: verified requirements merge atomically into `ensem/work`; you inspect the candidate and approve final delivery into your target branch.

---

## Why Ensem? (Zero-Intrusion Guarantees)

- **Never touches your CLI global configs**: Reuses your existing `claude`, `codex`, `agy`, or `dsh` logins via per-invocation CLI flags and isolated environment variables. Headless runs automatically suppress external hooks and CLI auto-update prompts.
- **Never pollutes target repositories**: No `.ensem/` config folders committed to your repo, no `.git/config` mutations, and no switching your checked-out branch. Local `.env` / `.env.local` (or `.worktreeinclude`) files are safely bridged into worktrees and excluded from Git snapshots.
- **Sandboxed verification gates (macOS Seatbelt)**: `--setup` and `--check` run under `sandbox-exec` restricted to the active worktree, temporary directories, and redirected toolchain caches (`GOCACHE`, `COREPACK_HOME`, `UV_CACHE_DIR`, `XDG_CACHE_HOME`), blocking writes to `.git`/main repo and blocking reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, and CLI credential folders by default.
- **Decoupled daemon + CLI + desktop UI**: A single local TypeScript daemon (`node:sqlite` + authenticated `127.0.0.1` WebSocket JSON-RPC) drives both the `ensem` CLI and the Electron + React desktop app. Close the window anytime — background runs continue safely.
- **Zero native addons**: Pure TypeScript on Node 26 (`node:sqlite` + native type-stripping), with subprocesses launched strictly via argument arrays.

---

## Architecture

```mermaid
flowchart LR
  UI["Electron + React Desktop"] -- "WebSocket JSON-RPC (127.0.0.1)" --> D["Local Daemon"]
  CLI["ensem CLI"] -- "WebSocket JSON-RPC" --> D
  D --> O["Orchestrator & Chat Engine"]
  O --> R["AgentRunner (Structured JSON)"]
  R --> C1["claude -p"]
  R --> C2["codex exec"]
  R --> C3["agy / dsh (optional)"]
  O --> W["External Git Worktrees + Seatbelt Gate"]
  D --> S[("node:sqlite")]
```

---

## Prerequisites

- **macOS** (current primary target)
- **Node.js `>= 26`** (built-in `node:sqlite` and native `.ts` execution)
- **pnpm `11.x`** (`pnpm@11.28.5`)
- **Git `>= 2.38`**
- At least **2 distinct model CLIs** installed and signed in locally (for heterogeneous writer/reviewer separation), for example:
  - **Claude Code** (`claude`): `claude auth login`
  - **Codex CLI** (`codex`): `codex login status`
  - Optional advanced channels: `agy` (Antigravity CLI), `dsh` (DeepSeek Harness)

---

## Quick Start

### 1. Clone & Install

```bash
git clone https://github.com/VGhostHunter/Ensem.git
cd Ensem
pnpm install
```

### 2. Check Available Models & Channels

```bash
pnpm ensem models
```

This probes your locally installed CLI channels and displays live status (`[UP]`, `[DOWN(not_installed)]`, `[DOWN(not_logged_in)]`, or `[COOLDOWN(...s)]`).

> Optional: link `ensem` globally with `pnpm --dir core link --global` so you can run `ensem ...` from any directory.

### 3. Launch the Desktop Workbench

```bash
pnpm --filter @ensem/app build
pnpm --filter @ensem/app start
```

The desktop app shares the same background daemon and data directory (`ENSEM_DATA_DIR`, defaulting to `~/Library/Application Support/Ensem`) as the CLI.

### 4. Or Run Directly from the CLI

```bash
# Register an existing Git repository
pnpm ensem project add /path/to/your-repo \
  --name my-app \
  --setup "pnpm install --prefer-offline" \
  --check "pnpm test"

# Submit a requirement (discussion -> split -> write -> gate -> cross-review -> merge to ensem/work)
pnpm ensem run "Add dark mode toggle with persisted user preference"

# Check pending questions / approvals / escalations
pnpm ensem inbox --list

# Inspect requirement metrics & review summary
pnpm ensem report

# Deliver verified ensem/work commits into your target branch
pnpm ensem deliver main --request-approval
```

---

## CLI Reference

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

## Custom Model Profiles (`models.json`)

Ensem discovers models from your installed CLIs automatically, and you can customize model profiles in `~/Library/Application Support/Ensem/models.json` (or `<ENSEM_DATA_DIR>/models.json`):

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

- `claude`, `codex`, and `agy` support optional `reasoningEffort` (`low` | `medium` | `high` | `xhigh`).
- `dsh` supports optional `provider` when routing through a custom provider configured in your local `dsh` profile.

---

## Development & Verification

```bash
pnpm lint                    # oxlint (--deny-warnings)
pnpm typecheck               # TypeScript strict check across all workspaces
pnpm test                    # Vitest suite (uses FakeRunner, no real CLI calls)
pnpm --filter @ensem/app build
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md), and [Roadmap](docs/ROADMAP.md) for more details.

---

## Compatibility & Compliance Notice

Ensem orchestrates AI coding CLIs that are **already installed and signed in on your own machine**. During headless execution, it disables external hooks and CLI auto-update prompts so background runs stay quiet and non-interactive.

Such invocation patterns may conflict with the Terms of Service of individual CLI vendors. Please review and comply with the applicable terms before use; you are solely responsible for any consequences of using Ensem with third-party CLIs. Ensem is an independent open-source project and is not affiliated with, endorsed by, or supported by Anthropic, OpenAI, Google, or DeepSeek.

---

## License

[MIT](LICENSE) © 2026 VGhostHunter

Bundled font license: Inter ([OFL 1.1](app/public/fonts/Inter-OFL.txt)).
