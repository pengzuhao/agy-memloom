# Security Policy

## Local-First Privacy & Threat Model

**MemLoom** is designed as a **100% local-first** personal knowledge base and AI Agent memory engine. Your knowledge stays on disk as plain Markdown files under your control:

- **Zero Telemetry & Local-Only Defaults**: MemLoom sends no analytics, crash reports, or cloud sync payloads. The optional HTTP/Web UI server binds strictly to `127.0.0.1` with strict `Host`, `Origin`, and `Content-Type` CSRF checks plus CSP/XFO headers.
- **Pre-Storage Secret Redaction**: Connectors (`antigravity`, `agent-jsonl`, `local-files`, `pdf`, `web-url`) scrub common credentials (API keys, GitHub/GitLab PATs, AWS keys, Bearer tokens, PEM private keys, webhook URLs) before writing candidates to disk.
- **No Plaintext API Keys in Config**: Embedding and distiller settings in `.memloom/config.json` store only `apiKeyEnv` (environment variable names), never raw API keys. Local Ollama auto-probing is restricted strictly to loopback (`127.0.0.1`, `localhost`, `[::1]`).
- **Path-Traversal & Symlink Confinement**: Memory IDs are validated against strict UTF-8 safe patterns (blocking `/`, `\`, `..`, and null bytes). All reads/writes verify `fs.realpath` stays inside `vaultRoot`, and directory scanners skip symlinks escaping the vault boundary.
- **OWASP SSRF Guard on Web Ingestion**: The `web-url` connector restricts schemes to `http:`/`https:`, resolves DNS to reject private/loopback/link-local/cloud-metadata/CGNAT/ULA IP ranges, re-checks every redirect hop manually, and enforces streaming byte and timeout limits.
- **MINJA Anti-Poisoning Boundary**: Imported web pages default to `trustLevel: 'untrusted'`, and auto-distilled candidates default to `'auto'` in `inbox/`. Async `prefetch` strictly refuses `inbox`, `untrusted`, `superseded`, and `archived` entries.

## Important Caveats

- Automated secret redaction reduces accidental credential storage but cannot guarantee 100% recall for custom internal token formats. Review `inbox/` items before approving them to `verified`.
- Plain Markdown files in `<vault>/` are stored unencrypted on disk so they remain readable by Git, Obsidian, and standard editors. Use OS-level full-disk encryption (FileVault / BitLocker / LUKS) to protect data at rest.

## Reporting a Vulnerability

If you discover a security vulnerability—such as:
- A path-traversal or symlink-escape bug in vault or connector I/O,
- An SSRF bypass in `src/connectors/ssrf.ts` or `web-url`,
- A CSRF/XSS issue in the local Web UI or MCP App panel,
- A MINJA trust-boundary bypass allowing untrusted/inbox content into `memory_prefetch`,

please report it privately via GitHub Security Advisories (or directly to the maintainers) instead of opening a public issue. Include:

1. Affected version/commit and reproduction steps.
2. Synthetic proof-of-concept input (never include real production credentials).
3. Expected vs. observed behavior.

We aim to acknowledge reports within 72 hours and ship a verified fix promptly.
