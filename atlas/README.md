# research-os: how it works

Mapped at 2026-12-29 from commit 4c67044 by Atlas 1.28.0.

## What this is

10 parts, mostly TypeScript (439 files), JavaScript (8), Astro (3) and CSS (2). Work enters through 6 doors; CI and Release each reach 2 parts, and CI is followed because a pull request goes through it. It publishes to npm. It deploys a site to GitHub Pages. People run research-os. People import @mcptoolshop/research-os.

## What changed since 2026-12-29 (d6e96df)

- CI's push trigger no longer names `**/*.md` and `docs/**`.
- CI now also runs test/contradictions-resolve-unit.test.ts, test/docs-config-and-cli-parity.test.ts, test/indexer-concurrency-and-resolutions.test.ts and 3 more.
- Release now also runs test/contradictions-resolve-unit.test.ts, test/docs-config-and-cli-parity.test.ts, test/indexer-concurrency-and-resolutions.test.ts and 3 more.
- .github/workflows/ci.yml is now read by test/docs-config-and-cli-parity.test.ts.
- .github/workflows/codeql.yml is now read by test/docs-config-and-cli-parity.test.ts.
- .github/workflows/release.yml is now also read by test/docs-config-and-cli-parity.test.ts.
- And 20 more new writers and readers of places.
- 12 files added, 2 removed and 82 changed content, across 5 parts.

## What comes in

1. **CI.** On a pull request to main; on a push to main except when only .gitignore or LICENSE change; or by hand. Runs test/audit-aggregate.test.ts, test/audit-run.test.ts, test/calibration-aggregate.test.ts and 229 more; builds src/calibration/aggregate-receipt-schema.ts, src/calibration/aggregate.ts, src/calibration/receipt-schema.ts and 3 more; checks src/.
2. **Release.** When a tag matching `v*.*.*` is pushed; when a release is published; or by hand. Runs test/audit-aggregate.test.ts, test/audit-run.test.ts, test/calibration-aggregate.test.ts and 229 more; builds src/calibration/aggregate-receipt-schema.ts, src/calibration/aggregate.ts, src/calibration/receipt-schema.ts and 3 more; checks src/.
3. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
4. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`13 9 * * 3`), Wednesday at 09:13 UTC; or by hand. Runs no file this map can see.
5. **@mcptoolshop/research-os** (the package people import). Loads src/index.ts.
6. **research-os** (a command people run). Runs src/cli.ts.

## What happens through CI

1. The workflow runs 232 files in test; it builds 6 files in src; it checks src/ in src.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Release** runs test/audit-aggregate.test.ts, test/audit-run.test.ts, test/calibration-aggregate.test.ts and 229 more, builds src/calibration/aggregate-receipt-schema.ts, src/calibration/aggregate.ts, src/calibration/receipt-schema.ts and 3 more, checks src/, publishes to npm, and creates a GitHub release on a tag push or by hand.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**@mcptoolshop/research-os** (the package people import) loads src/index.ts.

**research-os** (a command people run) runs src/cli.ts.

## What breaks what

- **src** is imported by 1 part (scripts), and by 1 more only from tests; it sits on the path of 4 doors.
- **test** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since 0 source files reach 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

- **scripts** is imported by no test.

## Written but never read

- **calibration/reviewer-profiles/** holds files written by scripts/reviewer-calibration.mjs and read by nothing else in this repository.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

- **calibration/reviewer-profiles/** holds files written by scripts/reviewer-calibration.mjs.

## Hand-authored

People write .github/, docs/, the repository root, site/ and templates/. The data in examples/ is written by no code this map names; 12 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → src/index.ts → src/intake/scaffold.ts → src/intake/schema.ts → src/review/reviewer-options-schema.ts

Read those in order to follow one pull request end to end.

## What this map cannot see

- 1 import could not be resolved: `src/indexer/sync.ts` loads `@mcptoolshop/repo-knowledge` when it is installed, which is not declared.
- 12 writes and 15 reads use paths built at run time and are not named here.
- 95 writes and 211 reads go to the directory the command is run in or a path their caller passes, not to this repository.
- 51 writes and 143 reads go to a path their caller passes, not to this repository.
- 4 writes and 6 reads go to a temporary directory, not to this repository.
- 2 writes and 1 read go to a temporary directory or a path their caller passes, not to this repository.
- 2 reads go to the directory the command is run in (README.md), not to this repository.
- 4 commands are built at run time and not followed, 3 of them in tests.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
