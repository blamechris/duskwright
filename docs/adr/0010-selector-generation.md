# ADR 0010 — Selector generation for the element picker

- **Status:** Proposed
- **Relates to:** epic E4, issue #33; ARCHITECTURE.md sections 2 and 5; ADR 0009

## Context

The picker cannot tag a page element, so it addresses one with a CSS selector stored in a rule
(`Rule.selector`, `Rule.selectorMeta`). `src/picker/selector.ts` generates that selector. It only
reads the page: `querySelectorAll`, `getAttribute`, `classList`, `getRootNode`.

## Decisions

1. **Order.** Stable `id`, then semantic attributes (`data-testid`, `role`, `aria-label`, `name`,
   alone, then with the tag, then several together), then stable classes (alone, with the tag, then
   up to three together), then an `:nth-child` path. The first candidate that passes verification wins.
2. **Verification, not assumption.** A candidate is accepted only if `root.querySelectorAll(candidate)`
   returns exactly the target. A candidate the engine rejects or that over-matches is skipped.
   `expectedMatches` is the measured count: 1 for every pick of strategies 1-3 and for a structural
   path. The one case where it can exceed 1 is a structural path inside a shadow root with no
   anchor whose path also occurs in a nested element; it is then the measured count. (Zero is
   returned only if the engine rejects a selector this module built; that is not a valid
   `expectedMatches` for the rule schema and the caller should treat it as a failure.)
3. **Structural anchoring.** Walking up from the target, each ancestor is tried against strategies
   1-3 with the same uniqueness check. The nearest ancestor that is uniquely addressable becomes
   the head (`#app > div:nth-child(1) > ...`). With none, the path starts at `:root` in a document;
   in a shadow root it starts at the top-level child.
4. **Stability filters.**
   - Ids are rejected on the ARCHITECTURE.md pattern `/\d{4,}|[a-f0-9]{8,}/i` (this also rejects
     year-like ids such as `footer-2024`), on `ember<digits>`, and on React `useId` shapes (`:r1:`).
   - Classes are rejected on the same pattern; emotion (`css-*`, `emotion-*`); styled-components
     component ids (`sc-*`); `_hash` and CSS-modules `__hash`/`___hash` suffixes containing a digit;
     `jsx-<digits>`; `svelte-*`; and a short list of transient state classes (`active`, `selected`,
     `open`, `is-*`, `has-*`, ...). Styled-components' bare generated names (for example `kZMBdN`) are
     NOT detected: they have no prefix to key on, and a camelCase heuristic would reject real names.
     Such a class can be picked if it is unique at generation time; the drift check on reapply is the
     backstop.
   - Attribute values matching the id pattern are rejected, except `aria-label`, which is human text;
     it is rejected only when longer than 80 characters.
5. **Escaping.** Identifiers go through `CSS.escape`; where it does not exist (jsdom) the CSSOM
   algorithm in `cssEscapeFallback` is used. Attribute values reuse `escapeCSSString` from
   `src/purity/inline/keys.ts` (backslash, quote, CR/LF/FF). A real-Chromium test checks that the
   fallback and `CSS.escape` agree on awkward inputs.

## Confidence

| Strategy | Confidence |
|---|---|
| `id` | 0.95 |
| `attr` | 0.85 |
| `class` | 0.65 |
| `structural` | 0.50 minus 0.04 per path segment, floored at 0.10 |

The score is a function of the strategy that won, as `selectorMeta.confidence` is defined (section
5). Ids are the strongest anchor and survive restyling and reordering; semantic attributes survive
restyling but are authored text that can be reworded; classes survive reordering but are the part
of markup most often renamed; a positional path breaks on any sibling insertion, and each segment is
one more place for that to happen. Monotonicity is tested: strategy order is strictly decreasing, every
structural score is below the class score, and structural scores never increase with depth. The
numbers are ordinal, not calibrated probabilities; no code reads them
yet.

## Shared engine with E2's inline-style path: not the same problem

Issue #33 asks for the module to be shared with E2's inline-style path. It cannot be, as stated.
`declarationSelector` in `src/purity/inline/keys.ts` returns `[style^="..."]`-style attribute-value
selectors that match every element whose `style` attribute contains a given declaration text; its
key is the declaration, and it deliberately matches many elements. Selector generation here
addresses ONE chosen element, from its id, attributes, classes and position. The inputs (a
declaration string versus a DOM element), the outputs (a many-element match set versus a verified
single element) and the failure modes (a mis-parsed declaration versus a drifting page) differ, so a
shared module would be an abstraction with no common behaviour.

What is shared is the escape helper: this module imports `escapeCSSString` from `keys.ts` for
attribute values, so there is one implementation of CSS string escaping. The criterion "both
consuming the same module" is therefore met only for that helper, and the inline engine was not
changed.

## Consequences

- `jest-environment-jsdom` is a new dev dependency (unit tests use jsdom per file). jsdom's selector
  engine does not resolve hex-escaped identifiers (`#\39 a`) and returns zero matches; verification
  then rejects the candidate and generation falls through, so the unit tests do not assert the
  `id`/`class` strategy for leading-digit or control-character names. The Playwright spec
  `tests/purity/selector-browser.spec.ts` asserts them in Chromium.
- A rule stores `expectedMatches`; reapplication (E3/E4 follow-ups) compares against it.
