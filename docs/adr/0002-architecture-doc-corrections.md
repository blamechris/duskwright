# ADR 0002 — Corrections to ARCHITECTURE.md after reading upstream

- **Status:** Accepted
- **Date:** 2026-07-25
- **Upstream audited:** `darkreader/darkreader` @ `9e71d744`
- **Relates to:** all epics; `ARCHITECTURE.md` §1, §2, §6, §7

## Context

`ARCHITECTURE.md` was written without access to the upstream source. The kickoff asks for
contradictions to be written down rather than silently resolved. This ADR is that list.

Most of the document survived contact with the source. Its analysis of *why* Dark Reader misses
sites (§1) is accurate, including the detail that upstream falls back to re-fetching CORS-restricted
CSS over the network — confirmed at `style-manager.ts:119-203` (`corsCopies`). The tiered engine
ladder (§3), the rule schema (§5), and the storage decisions (§5) need no correction. The items
below do.

## Corrections

### C1 — `inline-style.ts` does not use override classes (§2, high impact)

**Doc says:** it "handles `style="color: …"` elements by attaching override classes."

**Source says:** it writes into the element's inline style attribute directly —
`element.style.setProperty(customProp, value)` at `inline-style.ts:412`, plus marker attributes, plus
an outright deletion of page-authored declarations at line 612.

**Why it matters:** the doc's version implies the fix is "stop adding classes." The real fix is
replacing an inline-style write path with selector emission, which is a much larger job with a real
performance question attached. Fully inventoried in [ADR 0001](0001-upstream-purity-audit.md).

### C2 — upstream ships a `world: "MAIN"` content script (§6, high impact)

**Doc says:** "Isolated world only. Never use `world: "MAIN"`. Page-world execution is the fastest
route to violating the purity invariant."

**Source says:** `src/manifest-chrome-mv3.json:32` declares a content script with `"world": "MAIN"`.
It injects `stylesheet-proxy.ts`, which monkey-patches `CSSStyleSheet.prototype.insertRule`,
`deleteRule`, and the `adoptedStyleSheets` accessor so the extension can observe stylesheet
mutations made by page JavaScript. `mv3-proxy.ts` coordinates it and marks completion by writing
`document.documentElement.dataset.darkreaderProxyInjected`.

**Why it matters:** this is a real conflict, not a wording nit. The doc's rule is sound in intent —
page-world code is the easiest place to violate purity, and the proxy does in fact write a page
attribute. But the proxy is not decoration: without it, CSS-in-JS sites that insert rules through
the CSSOM (§1 cause 7) become invisible to the engine, which is one of the failure modes we exist to
fix.

**Decision:** keep the doc's rule as the default and treat the proxy as a **narrow, explicitly
justified exception**, not a general licence for page-world code. Concretely:

- The MAIN-world script's only job is observation — patch, report through `CustomEvent`, never write.
- Its `documentElement.dataset` write is removed (ADR 0001 item 9); handshake state moves into the
  event protocol.
- The purity harness runs with the proxy enabled, so any regression here fails CI rather than
  relying on the rule being remembered.
- If the harness cannot be made green with the proxy in place, the proxy loses and CSS-in-JS
  coverage degrades to the coverage-detection path (§3). Purity is the differentiator; CSS-in-JS
  coverage is table stakes we share with upstream.

This exception must be revisited in E2, not assumed settled.

**Resolved (2026-12-17, issue #25): kept as a narrow exception, with the observed deviations below.**

Evidence, measured in the repo's Playwright Chromium with and without the extension:

- The purity specs for `css-in-js.html` and `adopted-stylesheets.html` are green with the proxy
  installed. These two specs were not changed to wait for the proxy, so they do not by themselves
  prove it was active. `tests/purity/proxy-observation.spec.ts` does: it polls for the proxy flag
  (the proxy installs when the dynamic theme starts, not at document start) before probing, so
  that spec cannot pass vacuously.
- The proxy writes no DOM node, attribute or stylesheet of the page. The `documentElement.dataset`
  write is gone (ADR 0001 item 9).
- It was not strictly observation-only. Measured against the unpatched build, wrappers that
  re-listed arguments changed what page JS saw: `deleteRule()` with no argument deleted rule 0
  instead of throwing `TypeError`, `replaceSync()` with no argument cleared the sheet,
  `insertRule()` threw `SyntaxError` instead of `TypeError`, `define()`/`attachShadow()` with
  missing arguments threw a different `TypeError`, and `replace()` on a non-constructed sheet whose
  rejection the page handled, plus `define()` with an invalid name, each produced an extra
  `unhandledrejection` (the extension's own derived promise had no rejection handler). The
  wrappers now forward `arguments` unchanged, and `replace()` returns a single derived promise
  (`promise.then(report)`) with nothing else attached to it, so a rejection the page leaves
  unhandled raises exactly one `unhandledrejection` for the promise the page holds, and a handled
  one raises none. The spec compares, with and without the extension: return values and thrown
  errors (name and message) of the patched functions on the probed inputs, the
  `unhandledrejection` events of a handled `replace()` rejection, and the event count, reason name
  and `event.promise` identity of an unhandled one. It does not cover every argument shape or every
  patched member. Remaining difference: `replace()` now returns a promise derived from the native
  one, so it settles one microtask later than native and is not the native promise object; the
  resolved value (the sheet) and rejection reason are the same.
- The proxy's `__darkreader__disableConflictingPlugins` listener called the page's
  `WPDarkMode.deactivate()`, a call into page-owned code. It is removed, along with its dispatch.

Remaining deviations, accepted: `document.styleSheets` and `adoptedStyleSheets` getters return
wrappers (different object identity, and `styleSheets` omits our own sheets); on baidu.com,
brilliant.org and www.vy.no, `getElementsByTagName('style')` / `childNodes` filter out our
elements; the proxy dispatches `__darkreader__*` events on page nodes that page listeners can see.
None of these mutate page state; all make the extension detectable.

### C3 — `src/generators/modify-colors.ts` does not exist (§7, low impact)

**Doc says:** keep `src/generators/modify-colors.ts`.

**Source says:** `src/generators/` exists (`css-filter.ts`, `dynamic-theme.ts`, `static-theme.ts`,
`svg-filter.ts`, `text-style.ts`, `theme-engines.ts`), and `modify-colors.ts` exists — but at
`src/inject/dynamic-theme/modify-colors.ts`. The doc conflates two real paths.

**Why it matters:** only that a future agent told to read `src/generators/modify-colors.ts` will not
find it. Both directories are in the "keep" set regardless.

### C4 — the purity harness as specified cannot catch transient mutations (§2, high impact)

**Doc says:** snapshot `outerHTML` + stylesheet text, enable the extension, wait for settle,
re-snapshot, subtract our own nodes, assert byte-identical.

**Problem:** three of the violations in ADR 0001 (the `<meta name="darkreader-lock">` insert/remove,
the MV2 proxy script insert/remove, and the `disableConflictingPlugins` attribute war) are reverted
or re-applied before any final snapshot. A before/after diff passes while the page's own
MutationObserver has already fired. A gate that passes on a real violation is worse than no gate,
because it manufactures confidence.

**Decision:** the harness installs a `MutationObserver` on `document` with
`{subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true}`
**before** the extension is enabled, and asserts on the recorded mutation log in addition to the
snapshot diff. Records are filtered by proven ownership (our shadow host, our style element), same
as the snapshot subtraction. Byte-identical snapshots plus an empty filtered mutation log is the
gate.

### C5 — `adoptedStyleSheets` is observable, though still permitted (§2, low impact)

**Doc says:** appending our sheet to `document.adoptedStyleSheets` is "additive; not serializable
into the page's document model."

**Correction:** the serialization half is right — `outerHTML` does not include adopted sheets. The
implication that the page cannot see it is wrong: page JS can read `document.adoptedStyleSheets` and
enumerate ours. Upstream also *reassigns* the array wholesale
(`adopted-style-manger.ts:57, 70`) rather than appending.

> **Amended 2026-07-26.** This section originally added "…which detaches any array reference the
> page held." Measured in Chromium, it does not: `adoptedStyleSheets` is an `ObservableArray` whose
> setter writes through to the same backing object, so a held reference stays live. See the
> correction block on item 14 in [ADR 0001](0001-upstream-purity-audit.md) for the experiment.
> Append-only remains the rule below — it is free and obviously safe — but it is a style preference,
> not a fix for observable harm.

**Decision:** the operation stays allowed — the invariant forbids mutations the page can observe as
changes to *its own content*, and our sheet is not its content. But the rationale in §2 is
overstated and should not be relied on as "unobservable," and reassignment becomes append-only.

### C6 — three build targets to strip, not two (§7 / kickoff, low impact)

**Doc and kickoff say:** strip Firefox and Safari build targets.

**Source says:** upstream's targets are Chrome MV2, Chrome MV3, Firefox MV2, Firefox MV3, and
**Thunderbird** (`tasks/build.js:107-110`, `src/manifest-thunderbird.json`). There is no Safari
manifest to strip — upstream does not ship one. Safari support, where it exists, rides on the
generic MV2 path.

**Why it matters:** E1's "strip non-Chromium targets" acceptance criterion should name Firefox MV2,
Firefox MV3, and Thunderbird, and should not block on finding a Safari target that was never there.

## Consequences

- C1 and C4 change E2's scope and are the two corrections that would have cost real rework if found
  later.
- C2 leaves a genuinely open question — whether the MAIN-world proxy can coexist with a green purity
  harness — deliberately unresolved until E2 has the harness to answer it with.
- C3 and C6 are factual fixes to file paths and target lists.
- `ARCHITECTURE.md` is left **unedited** as the design of record. These ADRs are the diff against it,
  per the kickoff's instruction that contradictions be written down rather than resolved in place.
