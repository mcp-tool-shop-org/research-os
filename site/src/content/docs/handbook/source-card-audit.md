---
title: Source-Card Audit
description: Using `research-os source-card audit` to inspect source-type drift, surface missing publishers, and apply operator corrections via the override ledger.
sidebar:
  order: 10
---

The `source-card audit` command is the operator's primary tool for inspecting source-identity drift across a pack. It is read-only by default — safe to run at any time, including on frozen packs — and produces both a human-readable Markdown report and a machine-readable JSON artifact at `audits/source-card-audit.{md,json}`.

---

## When to run

Run `source-card audit` after:

- **Re-gather** — new evidence may have shifted source types or introduced previously-unseen publishers.
- **Import of external source cards** — cards authored outside the classifier ruleset may carry incorrect types.
- **Preparing for freeze** — confirm there are no outstanding mismatches or missing publishers before locking the pack.
- **Post-override verification** — confirm that a `--apply` batch resolved the findings it was meant to address.

It is safe to run on frozen packs. The audit will produce a report but refuse `--apply` if `audits/freeze-receipt.json` is present.

---

## Read-only audit

```bash
# Audit the pack in the current directory
research-os source-card audit

# Audit a specific pack root
research-os source-card audit --pack /path/to/pack

# Print the JSON report to stdout (also writes audits/source-card-audit.json)
research-os source-card audit --pack /path/to/pack --json
```

The command exits 0 regardless of finding counts — findings are informational, not gate-blockers. The operator decides which findings require correction.

---

## The 7 finding kinds

Each source card receives exactly one finding, assigned by the following precedence order:

| Priority | Kind | Meaning |
|----------|------|---------|
| 1 | `github_ui_html` | URL matches the GitHub UI HTML rule. These are repository browse pages, issue trackers, and PR views — not raw source content. Convert to raw URLs or replace with a content-bearing source. |
| 2 | `classifier_flagged` | URL matched a non-github flagged classifier rule. Investigate the `classifier_rule_hint` field for the specific flag. |
| 3 | `source_type_mismatch` | The classifier's rule-matched type disagrees with the card's `source_type`. Only fires when `classifier_rule_hint !== 'no-rule-match'` — extractor-typed cards (e.g. arxiv.org, which the extractor types `primary`) are not flagged when the classifier has no matching rule. |
| 4 | `publisher_mismatch` | Classifier and card disagree on publisher. Forward-compatible bucket — cannot fire in v0.4.0 (no `publisher_hint` in ClassificationResult). |
| 5 | `publisher_missing` | Card's `publisher` field is `null` and no publisher override is in effect. |
| 6 | `override_applied` | An operator override is in effect for this card (source type or publisher). The card is informational — no corrective action needed. Counted under the `no_action` total. |
| 7 | `no_action` | Card is clean. Classifier agrees with the card's type; publisher is present; no overrides. |

---

## Reading the Markdown report

The report at `audits/source-card-audit.md` contains:

- **Totals table** — `cards_scanned`, `cards_with_overrides`, `source_type_mismatches`, `publisher_missing`, `github_ui_html`, `classifier_flagged_other`, and `no_action` (which includes `override_applied` cards).
- **Findings table** — one row per card that is not `no_action`, showing `source_id`, URL (truncated to 60 chars), finding kind, raw type, classifier type, effective type, and whether an override is in effect.

Focus first on `github_ui_html` and `source_type_mismatch` rows — these indicate actionable classification errors. `publisher_missing` rows are lower priority but matter for downstream synthesis attribution.

---

## Authoring override entries

Override entries are JSON objects. The override schema (validated by `validateSourceCardOverride`) requires `source_id`, `url`, `reason`, `operator`, `created_at` (ISO 8601), `pack_version`, and at least one of `new_source_type`, `new_publisher`, or `clear_severities`:

```json
{
  "source_id": "src_aabbccddeeff",
  "url": "https://arxiv.org/abs/2501.00001",
  "reason": "Classifier has no rule for arxiv.org; extractor-assigned primary type is correct.",
  "new_source_type": "primary",
  "operator": "ops-team",
  "created_at": "2026-05-16T03:30:00Z",
  "pack_version": "0.16.1"
}
```

Or for a publisher correction:

```json
{
  "source_id": "src_aabbccddeeff",
  "url": "https://arxiv.org/abs/2501.00001",
  "reason": "Publisher field was null; confirmed publisher is 'arXiv'.",
  "new_publisher": "arXiv",
  "operator": "ops-team",
  "created_at": "2026-05-16T03:30:00Z",
  "pack_version": "0.16.1"
}
```

A single entry may set both `new_source_type` and `new_publisher`. The `reason` field is required and must be non-empty.

Collect entries into a JSON array file:

```json
[
  {
    "source_id": "src_aabbccddeeff",
    "url": "https://raw.githubusercontent.com/example/repo/main/README.md",
    "reason": "GitHub repository browse page — replace with raw README URL.",
    "new_source_type": "docs",
    "operator": "ops-team",
    "created_at": "2026-05-16T03:30:00Z",
    "pack_version": "0.16.1"
  },
  {
    "source_id": "src_112233445566",
    "url": "https://developer.mozilla.org/en-US/docs/Web/HTTP",
    "reason": "Publisher missing; confirmed from domain.",
    "new_publisher": "Mozilla",
    "operator": "ops-team",
    "created_at": "2026-05-16T03:31:00Z",
    "pack_version": "0.16.1"
  }
]
```

---

## Applying overrides with `--apply --from`

```bash
research-os source-card audit \
  --pack /path/to/pack \
  --apply \
  --from /path/to/proposed-overrides.json
```

Behaviour:

- **All-or-nothing** — all entries in the JSON array are validated before any write. If any entry fails schema validation, the entire batch is rejected and the ledger is unchanged.
- **Frozen pack refusal** — if `audits/freeze-receipt.json` is present, `--apply` is refused. Read-only audit is still allowed.
- **Idempotent ledger** — the ledger is append-only; re-applying the same entry adds a second row. The effective view (`getEffectiveSourceType`, `getEffectivePublisher`) takes the latest entry for a given `source_id`, so duplicate entries are harmless but unnecessary.

After a successful apply, re-run the audit to verify the findings have shifted to `override_applied`:

```bash
research-os source-card audit --pack /path/to/pack
```

A populated reference for the override JSON shape ships in the npm tarball at `examples/source-card-override.example.json` (v0.12.0+ R-016) — two realistic entries cover the common shapes (effective_source_type-only override AND clear_severities use).

### `--rebuild-cards` flag (v0.12.0+ R-013)

By default `--apply` writes only to the override ledger; persisted source-card JSON keeps its raw `source_type` / `publisher` values. The effective view (`getEffectiveSourceType`, `getEffectivePublisher`) applies the override layer at read time. Most code paths use the effective view — but the heuristic reviewer reads raw `card.source_type` directly, so overrides applied without re-gather did not propagate into reviewer decisions until v0.12.0.

The `--rebuild-cards` flag closes this gap:

```bash
research-os source-card audit --pack /path/to/pack --apply --from overrides.json --rebuild-cards
research-os source-card audit --pack /path/to/pack --rebuild-cards            # rebuild from current ledger; no new --from
```

Behavior:

- Routes each card through the SAME `buildCard()` function gather uses, with current overrides applied. No HTTP, no re-fetch — reconstructs `ExtractionResult` from persisted card fields + cached body at `evidence/raw/<src_id>.<ext>`.
- After rebuild, raw `card.source_type` equals the effective value. The reviewer's raw-field read pattern sees the override-effective value with no reviewer code change.
- Defense floor preserved: R-003 bot-check, R-005 word-count mismatch, R-009 identity guard all still fire during rebuild on the cached body. Severities captured in the rebuild ledger `before` AND `after` snapshots so any future silent-strip regression is visible.
- Append-only ledger at `evidence/source-card-rebuilds.jsonl` with `changed_fields ∈ {source_type, publisher, severities}` + `rebuilt_by ∈ {operator, system}`.
- Idempotent: re-running with no override change writes a ledger entry with `changed_fields=[]` and leaves card files byte-identical.
- Frozen-pack refusal applies — `--rebuild-cards` refuses to mutate cards on a frozen pack.

---

## Full correction loop

```
1. research-os source-card audit --pack <dir>
   → inspect audits/source-card-audit.md

2. Author a JSON array of override entries for the findings you want to correct.
   Save to proposed-overrides.json.

3. research-os source-card audit --pack <dir> --apply --from proposed-overrides.json
   → all entries validated, ledger appended atomically

4. research-os source-card audit --pack <dir>
   → confirm previously-flagged cards now show override_applied or no_action

5. Re-gather (if you updated source cards themselves, not just overrides).
   → re-audit after re-gather to confirm clean state before freeze.
```

The ledger at `evidence/source-card-overrides.jsonl` is preserved through freeze and exported in the `pack publish` archive — operator corrections survive the pack lifecycle.

---

## Severities (v0.10.0+)

In addition to the 7 finding kinds (which classify what's wrong with a source card's metadata), v0.10.0 introduces **severities** — upstream defenses that classify whether a source card's fetched content is trustworthy at all. Severities run as a pure function (`detectSeverities`) at audit time and at claim-extract time, so both surfaces see the same effective state.

| Severity | Action | Trigger |
|----------|--------|---------|
| `bot_check_or_captcha_detected` | HARD FAIL — quarantine from claim extraction | Compound: marker (`captcha` / `incapsula` / `cloudflare challenge` / `please verify you are human` / `robot check` / `_Incapsula_Resource` / `access denied`) paired with body-shape evidence (≤100 prose words by default). Independent signals: <2KB body with >50% `<script>` density; substantial scripts with ≤50 prose words after stripping; HTTP 200 + response time ≤100ms + body <2KB. |
| `extraction_suspect_word_count_mismatch` | WARN AND QUARANTINE | Fetched body word count ≤200 AND extracted card text ≥800 words AND ratio ≥4. |
| `source_identity_mismatch` (v0.11.0+) | HARD FAIL — quarantine from claim extraction | Extractor-emitted `card.title` disagrees with HTML `<title>` parsed from fetched body. Keyword overlap below threshold (default 0.2) fires. Reuses the discover-layer R-008 overlap helper (`tokenizeForRelevance` + `computeKeywordOverlap`) so threshold semantics are consistent across layers. Triggered by the v0.2 "rats and clonidine"/Barnes & Wagner confabulation case (overlap = 0). |

Quarantine excludes the source from claim extraction. Source cards are still written normally so the operator can inspect the fetched body and the extracted card side-by-side.

### Tuning thresholds per pack

Optional `audit.severity_thresholds` block in `research.yaml`. Each field is optional; absent fields fall back to `DEFAULT_SEVERITY_THRESHOLDS`.

```yaml
audit:
  severity_thresholds:
    bot_check:
      max_body_words_with_marker: 100
      max_bytes_for_script_density: 2048
      min_script_density_ratio: 0.5
      max_prose_words_no_marker: 50
      max_bytes_for_fast_response: 2048
      max_response_time_ms: 100
    extraction_word_count_ratio:
      max_source_words: 200
      min_extracted_words: 800
      min_ratio: 4
    identity_mismatch:                  # v0.11.0+ R-009
      min_overlap_threshold: 0.2
```

Defaults are starting points, not load-bearing. Raise `max_body_words_with_marker` if legitimate brief content trips R-003; raise `min_script_density_ratio` if heavy-JS-but-legitimate pages trip; lower `min_ratio` if confabulation happens at 2-3× ratios.

### Operator override via `clear_severities[]`

The v0.4 source-card-overrides ledger schema gains a third optional field. At least one of `new_source_type`, `new_publisher`, OR `clear_severities` must be present.

```json
{
  "source_id": "src_aabbccddeeff",
  "url": "https://example.org/papers/captcha-defense-study",
  "reason": "Source is a legitimate CAPTCHA-research paper; markers appear in body prose, not in challenge content.",
  "clear_severities": ["bot_check_or_captcha_detected"],
  "operator": "ops-team",
  "created_at": "2026-05-16T03:30:00Z",
  "pack_version": "0.16.1"
}
```

To clear the v0.11.0 `source_identity_mismatch` severity (e.g., when the page intentionally serves a generic title via a CMS placeholder while the body is legitimate), name it in `clear_severities`:

```json
{
  "source_id": "src_aabbccddeeff",
  "url": "https://example.org/articles/cms-placeholder-title",
  "reason": "Title element is a CMS placeholder; body content matches the cited paper title.",
  "clear_severities": ["source_identity_mismatch"],
  "operator": "ops-team",
  "created_at": "2026-05-16T03:31:00Z",
  "pack_version": "0.16.1"
}
```

Cleared severities are removed from the effective findings — claim extraction proceeds; audit kind drops back to existing precedence (e.g., `override_applied`). The override ledger remains append-only; clearing is a recorded operator decision, not a deletion.

A single entry may combine `clear_severities` with `new_source_type` or `new_publisher` corrections — the existing all-or-nothing batch + frozen-pack-refusal semantics apply unchanged.

### Gather-layer informational detection (v0.10.0+ R-004 hybrid)

Gather runs a lightweight marker+body-words check (R-003 Signal A only) using the same canonical `BOT_CHECK_MARKERS` const. When it fires, `fetch-log.jsonl` records `gather_outcome: "bot_check_detected"` and the operator sees `! bot_check_detected (marker:<x>, body_words=<n>)` on the progress line. Gather-layer detection is informational; the audit-layer R-003 is authoritative for the multi-signal quarantine path (per-pack thresholds, script-density, fast-response, full `reasons[]` in audit findings).
