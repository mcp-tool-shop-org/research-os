---
title: Known Limitations
description: Disclosed v1.0 known gaps — frozen-pack version stamp, npm provenance, indexer schema migration.
sidebar:
  order: 6
---

v1.0 ships with three known operator-visible limitations. Each is documented
here so the operator surface matches the [CHANGELOG `[Unreleased]`](https://github.com/mcp-tool-shop-org/research-os/blob/main/CHANGELOG.md) disclosure. None block release; all have a defined recovery or
mitigation path.

---

## B-E-001 — frozen-pack version stamp historical artifact

**Symptom.** Frozen packs published under v0.3.3 through v0.6.0 carry
`research_os_version: "0.1.0"` in `pack.manifest.json` and
`pack/research.yaml`, regardless of which release produced them. Audit JSONs
inside the same packs carry their contemporary version (`0.2.0` / `0.3.1` /
`0.3.2`) because the audit-emit path used the live version export.

**Cause.** `src/intake/scaffold.ts` carried a hardcoded `PACKAGE_VERSION =
'0.1.0'` constant from pre-v0.4 development. The audit-emit paths imported
`RESEARCH_OS_VERSION` from `src/index.ts` and stayed accurate; the scaffold
emit path did not. The 4-pack byte-identical regression continues to PASS
because verify-pack hashes frozen artifacts as-is — the regression has been
validating that the frozen falsehood reproduces.

**Scope.** Affected packs are immutable under Law 15 (freeze locks completed
research truth):

- `368d2361…` `research-os-self-dogfood` — manifest+yaml: `0.1.0`; audits: `0.1.0`
- `d71943c6…` `comfyui-workflow-durability` — manifest: `0.1.1`; yaml: `0.1.0`; audits: `0.1.0`
- `6511a044…` `xrpl-creator-token-durability` — manifest+yaml: `0.1.0`; audits: mixed `0.2.0` + `0.3.1`
- `55a65792…` `godot-export-runtime-durability` — manifest+yaml: `0.1.0`; audits: `0.3.2`

**Recovery.** The fix landed in the Stage B Phase 3 amend wave (B-E-001):
`src/intake/scaffold.ts` now imports the live `RESEARCH_OS_VERSION` constant.
Packs scaffolded under v1.0+ stamp the contemporary version correctly. **Existing
frozen packs are not re-stamped.** Their fingerprints are locked.

---

## B-E-004 — npm provenance attestation (resolved in v0.16.x)

**History.** Early releases verified via package-shasum only while npm publish ran from local sessions.

**Current status.** Release publishing runs from `.github/workflows/release.yml` using GitHub Actions OIDC trusted publishing with npm provenance attestation. Older pre-OIDC releases can still be verified via package-shasum and the GitHub release tag.

---

## B-A-003 — indexer schema-version check (enforced in v0.16.x)

**Current status.** `research-os index` now checks stored `SCHEMA_VERSION` on read and refuses incompatible or newer-than-tool SQLite index files cleanly instead of opening mismatched schemas. When upgrading across a breaking schema bump, rebuild the disposable acceleration layer:

:::caution[Destructive: deletes local index]
`rm .research-os/index.sqlite` removes the local SQLite acceleration layer.
The pack itself is unaffected (Law 8) and rebuilding via `research-os index build --all`
is idempotent — but any pending query state held only in the index file is lost.
Only run this on a documented `SCHEMA_VERSION` bump.
:::

```bash
# On SCHEMA_VERSION bump:
rm .research-os/index.sqlite
research-os index build --all
```

---

## Related pages

- [Recovery runbook](/research-os/handbook/recovery/) — partial-failure recovery for the long-running commands.
- [CLI Reference](/research-os/handbook/reference/) — complete command + flag reference.
