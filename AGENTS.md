# Guidelines for Agents Working in This Repository

## Repository Layout

- `shared/`: Domain types, Zod structured-output schemas, secret redaction, and RPC protocol contracts shared between core and UI.
- `core/`: Local daemon, SQLite store (`node:sqlite`), CLI agent runners, external Git worktree manager, verification gate, orchestrator, and `ensem` CLI.
- `app/`: Electron + React desktop UI (communicates with the daemon over local WebSocket RPC; never import `@ensem/core`).
- `scripts/`: Local CLI probe utilities (`pnpm probe`).

## Code Conventions

- **Node 26 native TypeScript (type-stripping)**: Strict mode. Do **not** use `enum`, `namespace`, or constructor parameter properties. Always include `.ts` extensions on relative imports and use `import type` for type-only imports.
- **Storage**: Use built-in `node:sqlite`; do not introduce native C++/Rust addons.
- **Subprocesses**: Always invoke `git` and agent CLIs via `execFile` / `spawn` with argument arrays — never through a shell.
- **Tests**: Co-locate tests as `*.test.ts(x)`. Write failing tests before implementing fixes or features. Unit tests must use `FakeRunner` and never invoke real external CLIs. Temporary Git repositories must be created via `mkdtemp` under `os.tmpdir()` and removed on teardown.
- **Primitives vs. Orchestration**: Keep `agents/`, `workspace/`, `models/`, `store/`, and `inbox.ts` 100% workflow-agnostic. Keep orchestration topology inside `orchestrator/` and centralize next-step routing in zero-I/O pure functions (`core/src/orchestrator/transitions.ts`). Reference `ALL_CHANNELS` for channel enums and drive UI states from backend data rather than hardcoded step lists.
- **Zero-intrusion invariants**: Never write Ensem config files into managed target repositories, never modify host CLI global configs (`~/.claude`, `~/.codex`, etc.), and never read host Keychain secrets directly.

## Branch, PR & Open-Source Hygiene

- **Branch & PR workflow**: For new features or fixes, branch from `main` (`feat/...`, `fix/...`), run the verification commands below, update `[Unreleased]` in `CHANGELOG.md` for user-facing changes, open a Pull Request, and wait for the `macos` GitHub Actions CI check to pass before merging.
- **Zero private leakage**: Never commit personal absolute paths (e.g. `/Users/<name>/...`), private repository names, internal/unreleased model codenames, private proxy/gateway names, or real credentials in source code, tests, docs, or commit messages. Construct synthetic secret test literals dynamically at runtime so static secret scanners do not false-positive.
- **No personal tracking docs in Git**: Do not commit personal handoff/progress logs (such as `docs/HANDOFF.md` or `docs/PROGRESS.md`) into this public repository; keep any local personal notes under `.local/` or `*.local.md` (both gitignored).
- **CI timezone safety**: Tests asserting formatted dates or times must be timezone-agnostic and pass under `TZ=UTC`.

## Verification

Before completing changes, run:

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm --filter @ensem/app build
```
