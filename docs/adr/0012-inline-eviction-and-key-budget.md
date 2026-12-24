# ADR 0012 — Inline rule eviction and the key budget

- **Status:** Accepted
- **Date:** 2026-12-24
- **Implements:** part of ADR 0004 implementation step 4 (eviction and the budget; not regions, `@scope` or the tier-4 filter)
- **Relates to:** ADR 0004, ADR 0005, ADR 0008; issues #68, #88

## Context

The inline engine keeps one rule per distinct declaration key, reference-counted by the elements
that carry it (ADR 0004). Nothing called `InlineStyleEngine.release()` for an element the page
removed. A removed element kept its references, so its rules stayed in the sheet until the next
theme reset. On a page that keeps replacing content with new colours (chat, feeds, heatmaps,
syntax-highlighted logs), the sheet grew for the life of the tab, every commit rewrote the
growing text into every attached sheet, and every `[style]` rule stayed in the bucket each styled
element is matched against.

Shadow roots were worse (#88). A discarded shadow root stayed reachable from four places: the
engine's sheet set, `shadowRootsWithOverrides` in `index.ts`, and the `treeObservers` and
`attrObservers` maps in `inline-style.ts`. Each pinned the root, its host and the host's
subtree.

Nothing bounded the key count either. ADR 0004 step 4 called for a budget, and named crossing it
as the trigger for escalation.

## Decisions

### D1. Removals reach the engine through the tree observer

`deepWatchForInlineStyles` already received `deletions` from `createOptimizedTreeObserver` and
ignored them. It now releases each removed node, every inline-styled element under it, and every
shadow root under it, nested ones included, by walking the same way `discoverNodes` does. That
is the mirror image of discovery.

The observer does not list removals in a batch it treats as huge (more than 1,000 records or
added nodes). For those, a **sweep** releases every registered element that is no longer
connected, and every watched shadow root whose host is not. The sweep is the backstop for any
removal the observer does not report one by one.

An attribute change is handled on a throttle, so its element may be gone by then. A disconnected
element is never registered: `overrideInlineStyle` releases it instead, so a late attribute
mutation cannot re-pin what a removal released.

### D2. "Already discovered" is asked of state that forgets

Upstream remembered discovered nodes in a per-root `WeakSet`. Releasing a removed node is only
safe if a node the page puts back is discovered again, and a `WeakSet` entry outlives the
removal, so a re-inserted element would have stayed unthemed for good. That is the hazard in
#88's scoping note.

Discovery now asks the engine (`has(element)`) for elements, and `treeObservers.has(root)` for
shadow roots. Both forget a node when it is released, so a re-inserted node is discovered
again. `has()` reads a `WeakMap` of elements already seen, which is wider than the strong set in
D4: an element whose style themes nothing is remembered without being held, so discovery stays
proportional to what is new, as upstream's `WeakSet` was. An element a site's
`ignoreInlineStyle` selector matches is not remembered, and costs one `matches()` per selector
each time discovery meets it again. An element
left with no inline attribute at all is not remembered, because D1's selector walk could no
longer find it to forget it. Every sweep forgets all seen elements, because a sweep can only
release the ones it holds; the cost is one idempotent re-registration per element on its next
discovery. This is what makes pruning by `!root.host.isConnected` safe here; on its own it was not.

### D3. The inline engine lets go of a discarded shadow root (#88)

When a shadow root is released, its observers are disconnected and dropped from the maps,
`detachSheet()` drops its sheet from the engine, and it leaves `shadowRootsWithOverrides`. Its
slots stay in `staticStyleMap`, which is a `WeakMap`, so a root that comes back reuses the same
slots, and `attachSheet()` refills them with the current rules.

### D4. The engine keeps a strong set of registered elements

A sweep has to find the removed elements, and a `WeakMap` cannot be iterated. A
`FinalizationRegistry` could release keys when an element is collected, but collection is
nondeterministic, and the rules would stay until the collector ran. So the engine holds a
`Set` of registered elements. This is only safe because every way an element leaves the page
reaches `release()`: D1's observer path, the sweep, or `resetRules()`. A removal the observer
misses (a deferred huge batch, say) is pinned at most until the next sweep. An element that
holds no rule and no deferred count is not kept at all, because once its last themable
attribute is gone D1's selector walk would no longer find it.

### D5. The budget is 2,048 observed keys, shared by every sheet

`MAX_LIVE_KEYS` caps the size of the rule table. That counts observed keys, not distinct logical
declarations, as #68 asks: ADR 0004 note 1 shows two serializations of one declaration are two
keys, and each costs a rule. The cap covers the whole page, because one table feeds the
document's sheet and every shadow root's.

The number comes from ADR 0004's own measurement. Every tier-1 selector is a `[style…]`
attribute selector, so all of them share one rule bucket, and each styled element is tested
against every rule in it. At 22.4 ns per element and rule, ARCHITECTURE.md §9's 100 ms budget is
crossed at about 2,112 rules against as many elements. 2,048 sits just under that, and above the
1,936 keys of `dense-inline-styles.html`, the corpus's count case, so no corpus fixture is
refused.

### D6. Crossing the budget: sweep, then refuse new keys, and count it

When a new key would not fit, the engine first asks the DOM layer to sweep (D1), so removed
elements are never what crowds out a live one. A sweep visits every registered element, so it
runs at most once per 64 registrations, or a quarter of the registered elements if that is
more. That keeps the cost amortized for a page pinned at the budget.

If there is still no room, the new key is refused:

- Keys that already exist are still shared. The budget caps distinct keys, not elements.
- A refused element is not cached as handled, so its next registration tries again: an
  attribute change, a re-insertion, or a theme change's full pass. Nothing re-registers it just
  because room was freed elsewhere, so a refused element that the page never touches again
  stays unthemed until one of those happens.
- Each refusal is counted in `stats().overBudget`. Debug builds warn once, from the commit path,
  the first time the count goes above zero, and log the stats after each full render pass
  (#87). `stats().elements` reports how many elements are held. The counter counts attempts,
  so retries inflate it, and a theme reset zeroes it along with the table.

The policy is first come, first served. The alternative, evicting a live key to admit a new one
(least recently used), un-themes one visible element to theme another. That is no better for the
user, and it churns the sheet on every frame of a page that sits at the budget.

### D7. The tier-4 container filter is not part of this change

#68 asks that crossing the budget escalate the region rather than degrade silently. This change
delivers only the counting half: D6 counts every refusal, but outside debug builds nothing acts
on the count yet. The tier-4 filter itself is not built here, for two reasons ADR 0004 already
records:

- **Open question 2** (what a user sees when a region escalates) is a product decision for the
  maintainer.
- **Risk 1**: the filter's raster cost has not been measured headful, and ADR 0004 says that
  must happen before step 4's filter is designed.

The `overBudget` counter is the signal a filter, or E6's coverage reporting, would act on. The
filter is tracked in #149.

## Consequences

Measured on `tests/fixtures/pages/inline-churn.html` by `tests/purity/inline-eviction.spec.ts`,
against the release build, headless Chromium. Node counts and heap are read after a forced GC.

| Step | Inline rules (before → after) | DOM nodes (before → after) | JS heap, KiB (before → after) | Time (before → after) |
|---|---|---|---|---|
| 1 generation (57 live colours) | 57 → 57 | 179 → 179 | 1,892 → 1,907 | n/a |
| 21 generations, 1,100 colours discarded | **1,157 → 57** | 579 → 579 | 4,645 → 4,349 | **60.3 s → 2.9 s** |
| `flood(3048)`, all kept alive | **3,050 → 2,048** | 6,155 → 6,155 | 5,751 → 5,168 | |
| Flood removed (after only) | 2 | 59 | 3,632 | |
| `virtualized-table.html`, full 60-frame scroll | 4 → 4 | 527 → 527 | 2,538 → 2,194 | |
| `dense-inline-styles.html` | 1,936 → 1,936 | 4,050 → 4,050 | 4,326 → 4,379 | |

"Before" is `main` at 39f39c27. Before the change, 41 generations did not finish within 180 s.
The 21-generation time is the eviction result that matters most.
Before, each commit rewrote a sheet that grew by 55 rules per generation into every shadow root
the page had ever made, 5 more per generation, so each generation cost more than the last, in
proportion to the square of the page's history. `virtualized-table.html` never grew, because its only themed declarations are four
colours shared by every row. #68's 4,009 "keys" counted distinct declarations, most of which
(`top:…px`) theme nothing and never become rules.

- The sweep is O(registered elements). It runs on huge mutation batches and, amortized, under
  budget pressure, never per element.
- ADR 0004 risk 3 (key *arrival rate*, not count) is still open. A page that adds one new
  declaration per frame while under the budget still pays a style flush per key.
- Only the inline engine's references to a discarded shadow root are released here. Two upstream
  watchers still hold one: the adopted-sheet manager, which also polls every frame per root, and
  the style-position watcher's tree observer. The table above shows it: 4 nodes per discarded
  host remain, and churn time still grows with the number of roots the page has had, though
  far more slowly. Tracked in #148, which carries the same rediscovery hazard as D2.
