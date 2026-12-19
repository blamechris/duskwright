# ADR 0011 — Selector degradation on reapply

- **Status:** Accepted
- **Relates to:** epic E4, issue #34; ADR 0008, ADR 0009, ADR 0010

## Context

A stored rule addresses an element by CSS selector (ADR 0010). Pages change: the element may be
gone, or the selector may now match elements it did not when the rule was saved. Applying the rule
anyway would theme the wrong thing, which this project treats as worse than not theming.

## Decisions

1. **Thresholds.** At evaluation the content script counts `document.querySelectorAll(selector)`
   (a read; a selector the engine rejects is `invalid`). The rule applies only when
   `1 <= count <= selectorMeta.expectedMatches`. `count === 0` is `no-match`;
   `count > expectedMatches` is `over-match`.
2. **Why no tolerance band.** The picker saves a selector only when it matched exactly
   `expectedMatches` elements at pick time (today always 1). With more matches now, there is no way
   to tell which one is the element the user chose. Fewer than expected but at least one still
   contains only elements the selector addressed, so it applies.
3. **No partial apply.** A degraded rule contributes no CSS. Each evaluation rewrites the
   `USER_RULES` slot from scratch with exactly the passing rules. `isPlainSelector` still runs first.
4. **Timing.** Evaluation waits until `document.readyState !== 'loading'` (`DOMContentLoaded`
   otherwise) and runs again on `load`, so an element not yet parsed is not reported missing.
   While the theme is active, same-document navigation and local rule changes also trigger a fresh
   evaluation. A URL change immediately withdraws the previous route’s rules. Only the latest read
   for the current URL may apply, and teardown invalidates pending reads.
5. **Status and notice.** Each frame's content script keeps its last evaluation's per-rule status
   (`applied | no-match | over-match | invalid`, with the count) and returns it for the
   `duskwright-rule-status` message. The popup asks only the active tab's top frame and, when any rule is
   degraded, shows the count, each selector and the reason. Nothing is written to the page.

## Consequences

- **Known limit:** the DOM is not re-evaluated on later mutations, in either direction. A rule whose
  element appears only after `load` (late client-side rendering) degrades and stays degraded. A rule
  that passed at `load` stays applied if the page later adds more matching elements, so it can then
  theme elements beyond the one that was picked until the next evaluation (navigation, a theme message or a rule change).
- The status is for the top frame only; frames are issue #35.
- Because the status lives in the content script, it is empty on pages where the theme is off.
