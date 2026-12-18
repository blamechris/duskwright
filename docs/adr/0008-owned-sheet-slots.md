# ADR 0008 — The owned sheet and its slots

- **Status:** Accepted
- **Date:** 2026-12-17
- **Refines:** ADR 0007 D2 (rule-index ranges become one grouping rule per style)
- **Implements:** ADR 0007 for sync styles (PR A of issue #20) and for static styles and shadow-root statics (PR B)
- **Relates to:** epic E2, issue #20

## Context

ADR 0007 moves the override sheets out of page DOM and into one sheet we own per
`DocumentOrShadowRoot`, ordered internally. Its D2 sketched the ordering as rule-index
*ranges* per page sheet. That bookkeeping is the part ADR 0007 itself called its honest cost
(risk 2): ranges grow and shrink as rules are rebuilt, and every inserted rule shifts every
range behind it.

The engine already writes through a narrow interface, `CSSBuilder` (`insertRule`, `deleteRule`,
`cssRules`), and already emits nested `@media` and `@layer` groups. That makes a simpler shape
available.

## Decisions

### D-A — One owned `CSSStyleSheet` per root, appended once, never removed

`src/purity/owned-sheet.ts` constructs one sheet per `Document` or `ShadowRoot` and pushes it
onto `root.adoptedStyleSheets` exactly once. The array is never reassigned and never spliced.

Teardown does not remove the sheet (that would be a splice of the page's array). It deletes the
sheet's rules and sets `sheet.disabled = true`; the next slot acquisition sets it back to
`false` and reuses the same sheet.

If the page reassigns the array and drops our sheet, the next render re-appends it. A cheap
`includes` check runs on every slot reset and on every adopted-sheet render
(`reattachOwnedSheet`). Nothing polls.

### D-B — Every logical style is one top-level grouping rule (a slot)

A slot is a single top-level grouping rule in the owned sheet. `stylesheet-modifier.ts` is
handed the slot's rule as its `CSSBuilder` instead of `syncStyle.sheet`, and writes into it
unchanged. Ordering among slots is the index of their grouping rule, so inserting a slot is one
`insertRule(text, index)` on a sheet we own. No range arithmetic exists.

Sync styles are wrapped in `@media screen {}`. Upstream's sync `<style>` was
`media="screen"` already, so the wrapper is behaviour-neutral.

Slots are ordered by band, then by document order of an optional anchor node:

| band | content | PR |
|---|---|---|
| `BASE_NORMAL` 10 | `@layer duskwright-base`: normal declarations of fallback, user-agent, text | B |
| `BASE_IMPORTANT` 20 | `@media screen`: their `!important` declarations, unlayered | B |
| `INVERT` 30, `INLINE` 40, `VARIABLES` 50, `ROOT_VARS` 60 | static styles | B |
| `SYNC` 70 | one slot per managed page sheet, anchored on its source element | A |
| `OVERRIDE` 80 | fixes.css, last | B |
| `USER_RULES` 85 | one slot holding the user's picked-element rules for the page | E4 |
| `MODE` 90 | static / filter / filter+ mode stylesheet; never coexists with the dynamic engine's slots | #116 |

`SLOT_BAND` defines all of them now so that PR B adds callers, not API. The slot API is
`acquireSlot(root, {band, anchor?, wrapper?})` returning `{builder, reset(), remove()}`.
`wrapper` is the grouping prelude, so PR B passes `@layer duskwright-base` without a change to
the module.

The ordering is a pure function (`src/purity/slot-order.ts`: `findSlotInsertIndex`) over
`{band, anchor}` and an injected document-order comparator, unit-tested without a browser.
The insertion index into the sheet is taken from the real rule index of the next slot, not
from the slot array position, so the two cannot drift.

When the page moves a source element, its slot's place in document order changed. The
manager calls `slot.move()`: it inserts a new grouping rule at the index the element's new
position calls for, carrying the old rule's `cssText`, then deletes the old rule, so the
override is never absent while the forced re-render is pending. (If the carried text does not
re-parse, an empty slot is seated and the re-render fills it.)

The modifier emits only style rules, `@media` and `@layer` groups (`createTarget` in
`stylesheet-modifier.ts`; `@supports` is flattened, and `@font-face`, `@keyframes`, `@import`
and `@namespace` are never emitted). Nothing the wrapper cannot hold is produced, so there is
nothing to hoist.

### D-C — Why the base styles are split

Upstream put fallback, user-agent and text styles at the start of `<head>`, so every page rule
beat them. Adopted sheets sort after all document sheets (ADR 0007 M1), so unlayered they would
beat page rules the engine did not override: for a declaration the engine refuses (a system colour such as
`mark{color:Mark}`) no override is emitted, and our user-agent `mark{color:...}` would win.
(`a{color:inherit}` is not such a case: the engine copies it into its sync slot, which sorts
after the base.)

Layered normal declarations lose to every unlayered page declaration and, being the
last-declared layer, beat page-layered ones. That is the old behaviour. But `!important` inside
a layer beats unlayered `!important`, including our own sync overrides (M-b hazard row), so the
important declarations are split into an unlayered copy placed before the sync slots.

Known residual change, same class as ADR 0007 D3: a base `!important` declaration now beats a
page's unlayered `!important` declaration that the engine refused to override.

Implementation (`src/purity/base-split.ts`, `acquireBaseSlots`): the style text is parsed in a
scratch constructed sheet and walked through the CSSOM. Each style rule's declarations are
partitioned by `getPropertyPriority()`; a rule with only one kind is kept verbatim, a mixed rule
becomes two rules with the same selector. `@media` and `@supports` are recursed into. The
user-agent style wraps itself in an anonymous `@layer` (`isLayerRuleSupported`), which is
recursed into too: its normal half stays in that nested layer inside `duskwright-base`, and its
important half is lifted out of the layer, since `!important` in any layer beats unlayered
`!important`. The layered half keeps the `media="screen"` the upstream `<style>` carried.
Shorthands come back from the CSSOM as longhands, which is equivalent, except when a longhand
reads back empty (a shorthand containing `var()`): that rule is kept whole in the layered half,
so its `!important` declarations cascade as layered important. `@container` and `@scope` rules
are also kept whole in the layered half. Pinned by `base-layer-cascade.html`, whose page rules
have the same specificity as the base rules (`:where()` scoping): page-unlayered `mark{color:Mark}`
beats the base; page-layered does not leak through; the page's `html{background-color:#f00 !important}`
paints the sync-modified red, not the base `!important` colour.

### D-D — fallback.ts and index.ts coordinate through an isolated-world global

Both bundles run in the extension's isolated world and share its `window`, but not their module
state, so the owned sheet for a root is registered on `window.__duskwrightOwnedSheets` and both
bundles' copies of `owned-sheet.ts` resolve the same sheet. `fallback.ts` acquires its base slots
in the document sheet and publishes `window.__duskwrightFallback = {remove}`; `index.ts` creates
its own fallback slots and then calls it, so there is no gap. No `.darkreader--fallback` DOM query
is involved. The early fallback's rules sit at the start of the sheet (everything is appended in
arrival order and the fallback arrives first), which is also where its band is.

## What was measured

Everything above rests on CSS behaviour, so it was measured in the repo's Playwright Chromium
with a throwaway probe, not modelled. Every row matched the decision.

### M-a — a top-level `@media screen {}` in an adopted sheet cascades as if unwrapped

Each pair is the same rules wrapped and bare; the computed colours were identical.

| case | wrapped = bare |
|---|---|
| later grouping rule wins an equal-specificity tie | `rgb(2,2,2)` |
| nested `@media (min-width:1px)` applies | `rgb(3,3,3)` |
| nested non-matching `@media` does not apply | `rgb(1,1,1)` |
| nested `@layer` loses to a later unlayered rule | `rgb(5,5,5)` |
| nested `@layer` applies on its own | `rgb(4,4,4)` |
| nested style rule (CSS nesting) | `rgb(6,6,6)` |

Slot operations on a live adopted sheet: `insertRule` into a slot's rule applies;
inserting a grouping rule at index 1 and at index 0 keeps the later slot winning
(`2, 2, 2`); deleting the last slot hands the cascade to the previous one (`7`).

### M-b — layer and importance interactions behind D-C

| competitors | winner |
|---|---|
| page unlayered normal vs base layered normal | page |
| page layered normal vs base layered normal | base |
| base unlayered `!important` vs later sync unlayered `!important` | sync |
| page layered `!important` vs base layered `!important` | page |
| hazard: base **layered** `!important` vs later sync unlayered `!important` | **base** (why important is split out) |
| residual: page unlayered `!important` vs base unlayered `!important` (adopted) | **base** |
| page unlayered normal vs later sync unlayered normal (adopted) | sync |
| base layered normal vs later sync unlayered normal | sync |

### M-c — `disabled` on an adopted constructed sheet

| step | computed colour |
|---|---|
| no sheet | `rgb(0,0,0)` |
| adopted | `rgb(9,9,9)` |
| `disabled = true` | `rgb(0,0,0)` |
| `disabled = false` | `rgb(9,9,9)` |
| rule inserted while disabled, then re-enabled | `rgb(5,5,5)`, array length unchanged at 1 |

### M-d — a sheet built in an isolated world applies

Through the built extension: a sheet constructed in the extension's own isolated world
(reached over CDP) and pushed onto `document.adoptedStyleSheets` changed the page's computed
colour. A sheet constructed in a separate isolated world by a script registered to run at
document start also applied. The sheet-theming specs (`tests/purity/sheet-slots.spec.ts`)
exercise the real path end to end.

## Consequences

- `insertStyle`, the position watcher and the `away` container are gone for sync styles. No
  node of ours is inserted for them, in `<head>`, `<body>` or a shadow root.
- ADR 0007 D3 is now pinned by `sheet-order-pin.html`: the override of an earlier sheet beats
  a later declaration the engine refused.
- `css-collection.ts` reads the sync slots of the document's owned sheet.
- Static styles (fallback, user-agent, text, invert, inline, variables, root-vars, override)
  and the shadow-root statics (inline, override, invert) are slots in their bands. Statics are
  written as text through `slot.setText()`, which parses in a scratch sheet and replaces the
  slot's inner rules, so the grouping rule keeps its index. `fixes.css` is last, as designed.
  The interim ordering PR A documented (every static `<style>` sorting before the adopted sync
  overrides) is gone.
- Removed: `injectStyleAway` and the `.darkreader-style-container` with both observers,
  `insertStyle`, every static `watchForNodePosition` (`setupNodePositionWatcher`,
  `stopStylePositionWatchers`), the delayed shadow-root re-creation observer (nothing of ours
  is in the shadow tree for a page to clear), and the MV2 `createOrUpdateScript` proxy
  `<script>` path. **Consequence:** builds that are not MV3 no longer inject the stylesheet
  proxy, because that injection was a `<script>` inserted into the page's `<head>`. Chromium
  MV3 injects it through the dedicated injector and is unchanged. The release workflow also
  publishes a Chrome MV2 artifact (`duskwright-chrome.zip`); that artifact is now degraded: with
  no stylesheet proxy, a page that mutates sheets through `insertRule` or `replaceSync` is not
  tracked. This is tracked as a separate issue (drop the MV2 artifact or document it).
- The `hostsBreakingOnStylePosition` list and `getStyleInjectionMode` are still in
  `injection.ts`, unused (ADR 0007 D4). A follow-up deletes them.
- The tightened purity harness (`tests/purity/ownership.ts`) treats any childList add or remove
  of one of our nodes under a page-owned node as a violation. The only exception is
  `#duskwright-host` on `<html>` (overlay host, E4). The `#duskwright-theme` exemption is gone:
  nothing creates that element.
- `collectCSS` (export) reads static slots by label (`getSlotCSS`) instead of querying
  `.darkreader--*` elements.
- Teardown (`removeDynamicTheme`) calls `releaseOwnedSheets()` after every manager has
  released its slot: the sheet's rules are deleted and `disabled = true`; it stays in the
  array. The next `acquireSlot` flips `disabled` back and reuses the sheet.
- The engine and the dark-theme detector treat the owned sheet as ours, not page content:
  `handleAdoptedStyleSheets` does not feed it to the variables store, the adopted-sheet manager
  does not theme it, and the detector disables it while measuring the page's own colours.
