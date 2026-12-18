# Roadmap

Duskwright is built epic by epic. There is no project board: each epic is a GitHub issue whose
sub-issues carry the work, and this file is the summary. **Status reflects code merged to `main`**,
not design — the design for every epic already exists in [`ARCHITECTURE.md`](ARCHITECTURE.md), and
the live state is always the [issue tracker](https://github.com/blamechris/duskwright/issues).

| Epic | Scope | Status |
|---|---|---|
| [E0 — Repo bootstrap](https://github.com/blamechris/duskwright/issues/1) | Repo creation, CI skeleton, working agreement, issue templates | Done |
| [E1 — Fork ingest](https://github.com/blamechris/duskwright/issues/2) | Import upstream, verify a clean MV3 build, rebrand, strip Firefox/Thunderbird targets, build the fixture corpus | Done |
| [E2 — Purity invariant](https://github.com/blamechris/duskwright/issues/3) | Audit and rewrite the engine's mutation surface; purity harness as a blocking CI gate | Done |
| [E3 — Rule engine](https://github.com/blamechris/duskwright/issues/4) | Rule schema, scope precedence, storage, migrations, export/import | **In progress** |
| [E4 — Element picker](https://github.com/blamechris/duskwright/issues/5) | Overlay, keyboard traversal, selector generation, iframe coordination | **In progress** |
| [E5 — Treatment primitives](https://github.com/blamechris/duskwright/issues/6) | Scoped filter, scoped recolor, media counter-filter, exclude | Not started |
| [E6 — Coverage detection](https://github.com/blamechris/duskwright/issues/7) | Luminance sampling, badge states, escalation into the picker | Not started |
| [E7 — Hard-case sites](https://github.com/blamechris/duskwright/issues/8) | Cross-origin sheets, shadow DOM, CSP, canvas apps; per-site fix catalog | Not started |
| [E8 — UI](https://github.com/blamechris/duskwright/issues/9) | Popup, options page, keyboard shortcuts, onboarding | Not started |
| [E9 — Upstream sync](https://github.com/blamechris/duskwright/issues/10) | Scheduled fixes-config pull from upstream with an automated PR | Not started |
| [E10 — Distribution](https://github.com/blamechris/duskwright/issues/11) | Store listing, privacy policy, screenshots, release automation | Not started |

**Non-negotiable ordering: E2 lands before E4 and E5.** Building the picker on an engine that still
mutates page DOM means retrofitting the guarantee later — which is how it would quietly get dropped.

## Where things stand

**E2 is closed.** Nothing the dynamic, static or filter engines generate is inserted into page DOM:
overrides live in one constructed sheet per document or shadow root, appended once to
`adoptedStyleSheets` and ordered internally by slot ([ADR 0008](docs/adr/0008-owned-sheet-slots.md);
#113, #115, #116). The purity harness now fails on any node we add under page-owned DOM other than the
picker host, with an **empty** known-violations baseline. The MAIN-world proxy is observation-only
(#114), the WP Dark Mode attribute war is gone (#110), and a Sheets-style document-model round-trip
runs in the purity suite (#111). Open follow-ups: throughput on the virtualized table
([#120](https://github.com/blamechris/duskwright/issues/120)) and the MV2 release artifact
([#117](https://github.com/blamechris/duskwright/issues/117)).

**E3** has the rule schema v1 with validation, scope matching and per-rule `chrome.storage.local`
storage (#109, [ADR 0009](docs/adr/0009-rule-schema-v1.md)). Precedence (#27), migrations (#29) and
export/import (#30) remain.

**E4** has selector generation with verified uniqueness (#118, [ADR 0010](docs/adr/0010-selector-generation.md))
and the overlay (#119): `Alt+Shift+D` opens it, a click saves a per-site rule, and the rule reapplies on
reload — an e2e test in CI proves the round trip. Remaining: keyboard traversal (#32), selector
degradation on reapply (#34), iframe coordination (#35), and the popup-button and context-menu entry points that ARCHITECTURE.md §4 specifies (UI work).
