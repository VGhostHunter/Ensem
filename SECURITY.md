# Security Policy

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately using GitHub's **Private Vulnerability Reporting** ("Report a vulnerability" under the Security tab of this repository).

Please include:
- A clear description of the issue and potential impact
- Reproduction steps or a minimal proof of concept
- Your macOS, Node.js, and CLI tool versions (with any tokens, paths, or private repo names redacted)

## Security Boundaries & Trust Model

Ensem is designed as a **local-first, zero-intrusion** orchestrator:

- **Host CLI configs are never modified**: Ensem invokes your already-authenticated local CLIs via per-invocation flags and strips unrelated credentials/environment variables. It does not read macOS Keychain secrets directly or reverse-engineer private vendor APIs.
- **Target repositories stay clean**: Discussion runs in read-only sandboxes; implementation runs in external Git worktrees under Ensem's own application data directory (`~/Library/Application Support/Ensem/worktrees/...`).
- **Verification gate isolation (macOS)**: `--setup` / `--check` commands run under macOS `sandbox-exec` (Seatbelt) restricted to the active worktree, temporary directories, and redirected toolchain caches, blocking writes to `.git` / main repo directories and blocking reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, and CLI credential directories by default.
- **Local RPC authentication**: The background daemon binds strictly to `127.0.0.1` and requires per-instance bearer token authentication plus origin checks.
- **Output redaction**: Secrets (API keys, bearer tokens, private PEM blocks) are redacted before persistence or streaming to logs and UI.
