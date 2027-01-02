# Contributing to `research-os`

Thank you for your interest in contributing to `research-os`.

## Prerequisites

- **Node.js** `>= 22.12` (CI runs on Node 22 and Node 24; release runs on Node 24)
- **npm** (use `npm ci` for reproducible installs)
- Optional: [`ollama-intern-mcp`](https://github.com/mcp-tool-shop-org/ollama-intern-mcp) and a local Ollama daemon for live LLM replay tests (mocked/deterministic unit and fuzz tests run without external services)

## Local Development

```bash
git clone https://github.com/mcp-tool-shop-org/research-os.git
cd research-os
npm ci
npm run verify
```

`npm run verify` runs:

1. `npm run build` (`tsup`)
2. `npm run typecheck` (`tsc --noEmit`)
3. `npm run lint` (`eslint src/`)
4. `npm test` (`vitest run`)

If you add or reorganize files across repository boundaries, also verify the repository boundary map:

```bash
npx @dogfood-lab/atlas@1.28.0 check
```

## Pull Request Guidelines

- Keep changes focused and include targeted tests (including regression/property tests for parser, validator, or security fixes).
- Do not commit secrets, tokens, build outputs (`dist/`), or personal paths.
- Ensure `npm run verify` and `npm audit --audit-level=high` pass before opening a pull request.
- All changes to `main` go through pull requests and must pass the `verify (22)` CI check.

## Security

Please report security vulnerabilities privately via [SECURITY.md](SECURITY.md).
