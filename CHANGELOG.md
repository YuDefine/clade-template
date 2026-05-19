# Changelog

All notable changes to clade-template will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] — 2026-05-19

Initial public release. Infrastructure layer extracted from a private
central-hub repo, with all maintainer-specific identifiers stripped via
profile-driven sanitization.

### Added

**Infrastructure (29 files)**:

- `scripts/{publish,propagate,sync-rules,sync-plugins,sync-vendor,sync-consumer-meta,init-consumer,bootstrap-hub,_validate-manifests,audit-vendor-checkout}.mjs`
- `scripts/lib/{consumer-detect,sanitization-governance,vendor-targets,plugin-sync,gitignore-governance,npmrc-governance,oxfmtignore-governance,hub-scripts}.mjs`
- `vendor/oxc-shared/preset.mjs` (oxlint + oxfmt baseline)
- `vendor/scripts/{claim-helper,locked-projection}.mjs` (multi-session coordination + LOCKED filter)
- `registry/consumers.schema.json` (per-consumer registry incl. `sanitization_profile`)
- `manifest.schema.json` (consumer `hub.json` schema, open-ended modules block)

**Heavy example content (62 files)**:

- `rules/core/` — 39 sanitized rules (commit / scope-discipline / output-hygiene / manual-review / evlog-adoption / worktree-default / spectra integration / etc.)
- `plugins/hub-core/skills/` — 23 sanitized skills (spectra fork × 14, design × 2, handoff, review-archive / readiness / screenshot, screenshots-archive, subagent-dev, upgrade-packages, wt) + plugin.json

**Tooling**:

- `bin/audit-template-leak.mjs` — CI guard scanning rules/ + plugins/ + scripts/ + vendor/ + docs/ + meta files for known maintainer-specific identifiers (regex + negative lookahead so `clade-template` itself isn't flagged)
- `bin/strip-to-clean.mjs` — wipe heavy-example content (rules/core/*.md + rules/modules/ + plugins/hub-core/skills/) for stranger who wants to start from empty skeleton; refuses on dirty working tree (safety) + `--dry-run` preview + `--force` override

**Tests**:

- `test/sanitization-governance.test.mjs` — 9 unit tests with neutral fixtures, covering profile-driven API, long-first ordering, marker strip, leak detection, idempotency

**Documentation**:

- `README.md` — landing page + two usage paths
- `ARCHITECTURE.md` — design reference (~250 lines)
- `docs/QUICK_START_FULL.md` — heavy-example path tutorial
- `docs/QUICK_START_CLEAN.md` — empty-skeleton path tutorial
- `docs/PROPAGATE_FLOW.md` — propagate.mjs deep-dive + dirty handling
- `docs/SANITIZATION_GUIDE.md` — profile authoring guide
- `docs/PITFALLS.md` — maintainer cookbook (8–12 common traps + prevention + fix)

**CI**:

- `.github/workflows/audit.yml` — runs `audit-template-leak.mjs` + `_validate-manifests.mjs` + sanitization tests on every push + PR

**License**: MIT.

### Sanitization audit

- Source: maintainer's private central-hub repo
- 8 token classes stripped (consumer business names × 5, client names × 2,
  maintainer paths/emails/domains × 4)
- 0 violations across 91 files scanned at release time
- CI workflow enforces 0-leak going forward
