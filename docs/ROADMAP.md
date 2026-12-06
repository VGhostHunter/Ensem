# Ensem Roadmap

[中文](ROADMAP.zh-CN.md)

This document summarizes what Ensem ships today in **Public Preview (`v0.1.0-preview.1`)** and where the project is headed next.

---

## Current Capabilities (`v0.1.0-preview.1`)

### Zero-Intrusion Local Runtime
- **Background daemon + CLI + Desktop UI**: A single local TypeScript daemon (`node:sqlite` + authenticated `127.0.0.1` WebSocket JSON-RPC) powers both the `ensem` CLI and the Electron + React desktop workbench. Closing the desktop window does not stop running work.
- **Host CLI reuse without config mutation**: Invokes already-authenticated local CLIs (`claude`, `codex`, and optional `agy` / `dsh`) with per-call model, effort, and sandbox flags while disabling external hooks and auto-updates in headless runs (see [Compatibility & Compliance Notice](../README.md#compatibility--compliance-notice)).
- **External Git worktrees & Seatbelt verification gate**: Every requirement builds in an isolated worktree under `~/Library/Application Support/Ensem/worktrees/...`, keeping your checked-out working tree untouched. Verification commands (`--setup` / `--check`) run under macOS `sandbox-exec` (Seatbelt) with redirected toolchain caches and credential isolation.

### Multi-Agent Engineering Pipeline
- **Multi-agent group chat & project incubation**: Brainstorm in a directory-free multi-model chat room, draft a design spec and implementation plan with peer review, approve the design gate, and convert directly into an executable project with split requirements.
- **Cross-model writer / reviewer / critic separation**: Enforces underlying-model heterogeneity so the same model family cannot review its own code, with automatic session resume, bounded renewal, deterministic failure short-circuiting, and self-healing for stale resume sessions.
- **Unified inbox & two-stage branch delivery**: Surfaces only blocking questions, approvals, and escalations to the user. Verified commits merge atomically into `ensem/work` first, and final delivery to your target branch runs a clean candidate verification before updating the branch ref.

### Desktop Workbench
- Three-view workspace covering **Unified Inbox**, **Multi-Agent Group Chat & Incubation**, and **Project Kanban / Requirement Detail / Model & Gate Settings**, with light/dark themes and live worktree diff inspection.

---

## Near-Term (Next Release: `v0.1.0`)

- **Full end-to-end scenario suite**: Deterministic multi-agent E2E tests covering group chat → incubation → design approval → requirement split → writer/reviewer/critic handoffs → verified delivery, backed by redacted protocol replay fixtures across channels.
- **Packaged macOS installer & release smoke checks**: Self-contained Electron packaging (`esbuild` + installer bundle), non-blocking initial window boot, automatic pre-migration SQLite snapshots, and automated cold-start release smoke tests.
- **One-click redacted diagnostics**: Export a sanitized diagnostic bundle (versions, channel probe summary, recent redacted daemon logs, DB size, and active worktree count) directly from desktop settings.

## Mid-Term

- **Per-requirement base branch**: Allow individual requirements within the same project to branch from a chosen base ref rather than sharing a single project default.
- **Richer diff & review ergonomics**: Whitespace-ignore toggle in candidate diffs, inline line-referenced interrupt notes during active runs, and staged progress reporting during verification gates.
- **Quota-aware scheduling**: Incorporate official CLI local quota telemetry to pace model selection smoothly before hitting window limits.
- **Broader channel & workflow extensibility**: Add support for additional public CLI agents and configurable workflow templates (e.g., fast-track single-review or parallel candidate exploration) built on top of the existing workflow-agnostic primitives.

## Long-Term

- **Persistent agent transport**: Optional long-lived stdio/protocol sessions to eliminate per-turn CLI cold-start latency while keeping terminal takeover seamless.
- **Cross-platform support**: Expand sandboxed verification gates and desktop packaging beyond macOS to Linux and Windows.
