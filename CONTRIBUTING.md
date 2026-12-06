# Contributing to Ensem

Thank you for your interest in contributing to **Ensem**!

Before participating, please review our [Code of Conduct](CODE_OF_CONDUCT.md). If you discover a security vulnerability, please report it privately as described in [SECURITY.md](SECURITY.md) rather than opening a public issue or PR.

## Prerequisites

- macOS (current primary target; see [ROADMAP](docs/ROADMAP.md) for cross-platform plans)
- Node.js `>= 26` (uses built-in `node:sqlite` and native TypeScript type-stripping)
- `pnpm` `11.x` (`corepack enable` or `pnpm@11.28.5`)
- Git `>= 2.38`

## Development Setup

```bash
git clone https://github.com/VGhostHunter/Ensem.git
cd Ensem
pnpm install
```

Run the full verification suite:

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm --filter @ensem/app build
```

Launch the desktop app from source:

```bash
pnpm --filter @ensem/app build
pnpm --filter @ensem/app start
```

## Architecture & Code Conventions

- **Packages**:
  - `shared/`: Domain types, Zod schemas, redaction, and RPC protocol shared by core and desktop UI.
  - `core/`: Daemon, SQLite store, agent runners, external Git worktree manager, verification gate, orchestrator, and `ensem` CLI.
  - `app/`: Electron + React desktop workbench (must never import `@ensem/core` directly; communicates over local WebSocket JSON-RPC).
- **TypeScript**: Strict mode executed directly by Node 26 type-stripping — do **not** use `enum`, `namespace`, or constructor parameter properties; include `.ts` extensions on relative imports; use `import type` for type-only imports.
- **Zero native addons**: Use built-in `node:sqlite`; spawn subprocesses with `execFile`/`spawn` argument arrays (never shell string interpolation).
- **Testing**: Co-locate tests as `*.test.ts(x)`. Unit tests must use `FakeRunner` and never invoke real external AI CLIs. Create temporary Git repositories under `os.tmpdir()` and clean them up after tests.
- **Workflow decoupling**: Keep `agents/`, `workspace/`, `models/`, `store/`, and `inbox.ts` workflow-agnostic primitives; route orchestration state transitions through pure functions in `core/src/orchestrator/transitions.ts`.

## Pull Request Guidelines

1. Branch from `main` using a descriptive name (`feat/...`, `fix/...`, `docs/...`).
2. Keep commits focused with conventional prefixes (`feat(core): ...`, `fix(app): ...`, `docs: ...`).
3. Ensure `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm --filter @ensem/app build` all pass locally.
4. Add a concise entry under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for user-facing changes.
5. Never commit personal paths, API tokens, local `.db` files, or private repository logs.
