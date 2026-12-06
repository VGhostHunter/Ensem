# Changelog

All notable changes to **Ensem** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0-preview.1] - 2026-12-06

Initial public preview release (build from source on macOS).

### Added
- **Local background daemon & CLI (`ensem`)**: Single-instance TypeScript daemon backed by built-in `node:sqlite` and authenticated `127.0.0.1` WebSocket JSON-RPC, with crash recovery, optional macOS `caffeinate` keep-awake, and redacted rotating logs.
- **Multi-agent orchestration**: Read-only codebase discussion, structured JSON Schema requirement splitting, heterogeneous cross-model writer/reviewer/critic separation, session resume with self-healing, bounded call renewal, and deterministic failure short-circuiting.
- **Zero-intrusion workspace isolation**: External Git worktrees under `~/Library/Application Support/Ensem/worktrees/...`, safe `.env` bridging excluded from snapshots, macOS `sandbox-exec` (Seatbelt) verification gates, and two-stage delivery (`ensem/work` -> verified target branch merge).
- **Multi-agent group chat & project incubation**: Directory-free roundtable chat rooms with peer-reviewed design specs, approval gates, and direct project conversion.
- **Electron + React desktop workbench**: Unified inbox, group chat & incubation wizard, project Kanban board, live worktree diff viewer, model/role/gate configuration, and light/dark themes.
- **Multi-channel CLI adapters**: Built-in adapters for `claude` and `codex`, plus optional `agy` and `dsh` channels with automatic host model discovery.

[Unreleased]: https://github.com/VGhostHunter/Ensem/compare/v0.1.0-preview.1...HEAD
[0.1.0-preview.1]: https://github.com/VGhostHunter/Ensem/releases/tag/v0.1.0-preview.1
