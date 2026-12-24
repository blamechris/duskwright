// PURITY REWRITE (E2, ADR 0004 + ADR 0005). This file is upstream, and upstream files get
// minimal edits — but `overrideInlineStyle` IS the violation the project exists to remove, so
// its body is replaced rather than trimmed.
//
// What upstream did: read an element's inline styling, compute a themed value, then write that
// value into the element's own `style` attribute as a `--darkreader-inline-*` custom property
// and tag the element with a matching `data-darkreader-inline-*` attribute. Both writes are
// serializable page state — ADR 0001 items 1-5, and the Google Sheets failure verbatim.
//
// What happens now: the element is read and never written. Its declarations are registered with
// a rule table (`src/purity/inline/`), which emits selectors matching the attribute text into a
// stylesheet we own. The observers, the element-discovery walk and the shadow-root plumbing
// below are upstream's and are untouched.
//
// Deliberately NOT carried over, each counted in `inlineStyleStats()` rather than dropped
// silently — see the ADRs for why none of them is expressible as a shared declaration key:
//   - SVG `fill` on non-`<text>` elements (geometry-dependent modifier, ADR 0005 D4)
//   - whole-`<svg>` inversion via `data-darkreader-inline-invert` (ADR 0001 item 6)
//   - `background-image: url(...)` and the `background=` attribute (async + identity-dependent)
//   - `var()`-valued and inline-`!important` declarations (ADR 0005)
//
// Also gone, because both existed only to survive our own writes: the loop detector (a page
// that rewrote its style attribute in response to ours), and the ProseMirror early return (an
// editor that rebuilt its HTML after we wrote). Neither can be provoked by a reader.
//
// Added (ADR 0012, #68 and #88): elements and shadow roots the page removes are released, so
// their rules, their sheet and their observers do not outlive them. Upstream's per-root
// `discoveredNodes` WeakSet is gone with it: discovery now asks the engine and the observer
// map, which forget a node when it is released, so a node the page puts back is found again.

import type {Theme} from '../../definitions';
import {push} from '../../utils/array';
import {isShadowDomSupported} from '../../utils/platform';
import {throttle} from '../../utils/throttle';
import {getDuration} from '../../utils/time';
import {iterateShadowHosts, createOptimizedTreeObserver} from '../utils/dom';
import {logWarn} from '../utils/log';
import {InlineStyleEngine} from '../../purity/inline/engine';
import type {TextSink} from '../../purity/owned-sheet';
import type {InlineEngineStats} from '../../purity/inline/engine';
import {createProbeExpander} from '../../purity/inline/expand';
import {createBrowserValidator} from '../../purity/inline/ignore';

import type {CSSValueModifier} from './modify-css';
import {getModifiableCSSDeclaration} from './modify-css';
import {variablesStore} from './variables';


const INLINE_STYLE_ATTRS = ['style', 'fill', 'stop-color', 'stroke', 'bgcolor', 'color', 'background'];
export const INLINE_STYLE_SELECTOR = INLINE_STYLE_ATTRS.map((attr) => `[${attr}]`).join(', ');

let currentTheme: Theme | null = null;
let ignoreImageSelectors: string[] = [];

/**
 * A detached element used to hand the modifier a style context.
 *
 * `getModifiableCSSDeclaration` reads sibling declarations off the rule it is given — border
 * widths, `mask-image` — so it needs *a* style object. It must not be the page element's:
 * the whole premise of declaration keying is that one rule serves every element carrying that
 * declaration, so an answer that varies by element is unsound no matter how convenient.
 *
 * Never inserted, never observed, invisible to the page — the same argument as the shorthand
 * probe in `expand.ts`.
 */
let modifierProbe: HTMLElement | null = null;

function themeDeclaration(property: string, value: string): string | null | Promise<string | null> {
    // Both shapes return a declaration SET rather than a value, and both are already marked
    // un-keyable before they reach tier 1. Refused here too, so the tier-2 attribute path
    // cannot reach the modifier factory and subscribe to variable type changes.
    if (property.startsWith('--') || value.includes('var(')) {
        return null;
    }
    if (!modifierProbe) {
        modifierProbe = document.createElement('div');
    }
    modifierProbe.style.cssText = '';
    modifierProbe.style.cssText = `${property}: ${value}`;

    asyncCancelled = false;
    const mod = getModifiableCSSDeclaration(
        property,
        value,
        {style: modifierProbe.style, selectorText: ''} as CSSStyleRule,
        variablesStore,
        ignoreImageSelectors,
        isAsyncCancelled,
    );
    if (!mod || !currentTheme) {
        return null;
    }
    const themed = typeof mod.value === 'function'
        ? (mod.value as CSSValueModifier)(currentTheme)
        : mod.value;
    if (typeof themed === 'string') {
        return themed;
    }
    return themed instanceof Promise ? themed : null;
}

let engine: InlineStyleEngine | null = null;

function inlineEngine(): InlineStyleEngine {
    if (!engine) {
        engine = new InlineStyleEngine({
            themer: themeDeclaration,
            expand: createProbeExpander(),
            isValidSelector: createBrowserValidator(),
            // The key table is full: drop whatever the page has removed before refusing a key.
            onPressure: sweepDetached,
        });
    }
    return engine;
}

/**
 * The current rule text. Empty until elements have been registered — the sheet is filled in by
 * `commitInlineStyles()` as they are discovered, not once at startup.
 */
export function getInlineOverrideStyle(): string {
    return inlineEngine().buildCSS();
}

/** Keep one of our `<style>` elements in sync: the document's, or a shadow root's. */
export function attachInlineStyleSheet(style: TextSink): void {
    inlineEngine().attachSheet(style);
}

/** Stop keeping a discarded shadow root's sheet in sync (#88). */
export function detachInlineStyleSheet(style: TextSink): void {
    inlineEngine().detachSheet(style);
}

/** Whether the first crossing of the key budget has been reported (ADR 0012 D6). */
let budgetReported = false;

/**
 * Drop every inline rule so the next registration pass re-themes each element (#86). Called on a
 * structural theme change, such as a mode toggle; the attached sheets are kept.
 */
export function resetInlineStyleRules(): void {
    inlineEngine().resetRules();
    // The refusal count starts again from zero, so a crossing after the reset is reported too.
    budgetReported = false;
}

/**
 * Write pending rules into every attached sheet. Cheap when nothing changed.
 *
 * Also the one place that notices the key budget being crossed (ADR 0012 D6), so the crossing
 * is reported when it happens, not only at the next full render pass.
 */
export function commitInlineStyles(): void {
    inlineEngine().commit();
    if (!budgetReported) {
        const stats = inlineEngine().stats();
        if (stats.overBudget > 0) {
            budgetReported = true;
            logWarn('Inline key budget crossed; new inline declarations are not themed (ADR 0012)', stats);
        }
    }
}

/** Theming this build cannot express, counted so the gap stays visible. */
export function inlineStyleStats(): InlineEngineStats {
    return inlineEngine().stats();
}

const commitInlineStylesThrottled = throttle(commitInlineStyles);

/**
 * Everything the engine can hold for a removed node (ADR 0012): the inline-styled elements, and
 * `<svg>` roots, whose deferred inversion count needs no inline attribute at all.
 */
const RELEASABLE_SELECTOR = `${INLINE_STYLE_SELECTOR}, svg`;

function getInlineStyleElements(root: Node, selector = INLINE_STYLE_SELECTOR) {
    const results: HTMLElement[] = [];
    if (root instanceof Element && root.matches(selector)) {
        results.push(root as HTMLElement);
    }
    if (root instanceof Element || (isShadowDomSupported && root instanceof ShadowRoot) || root instanceof Document) {
        push(results, root.querySelectorAll(selector));
    }
    return results;
}

const treeObservers = new Map<Node, {disconnect(): void}>();
const attrObservers = new Map<Node, MutationObserver>();

/** Told when a shadow root we watched has been discarded, so its sheet can be let go too. */
let onShadowRootRemoved: ((root: ShadowRoot) => void) | null = null;

function unwatchRoot(root: Node): void {
    treeObservers.get(root)?.disconnect();
    attrObservers.get(root)?.disconnect();
    treeObservers.delete(root);
    attrObservers.delete(root);
}

/** Release one discarded shadow root: its elements, its observers, and (through index.ts) its sheet. */
function forgetShadowRoot(root: ShadowRoot): void {
    getInlineStyleElements(root, RELEASABLE_SELECTOR).forEach((el) => inlineEngine().release(el));
    unwatchRoot(root);
    onShadowRootRemoved?.(root);
}

/**
 * Release a node the page removed, with every inline-styled element under it and every shadow
 * root under it, nested ones included. The mirror image of `discoverNodes` below.
 */
function forgetNodes(node: Node): void {
    getInlineStyleElements(node, RELEASABLE_SELECTOR).forEach((el) => inlineEngine().release(el));
    iterateShadowHosts(node, (host) => forgetShadowRoot(host.shadowRoot!));
}

/**
 * The backstop for removals the tree observer does not report one by one: a mutation batch too
 * big to diff, or anything else that slipped past. Releases every registered element that is
 * no longer in the document, and every watched shadow root whose host is not.
 */
function sweepDetached(): void {
    treeObservers.forEach((_, root) => {
        if (isShadowDomSupported && root instanceof ShadowRoot && !root.host.isConnected) {
            forgetShadowRoot(root);
        }
    });
    inlineEngine().sweep((token) => (token as Node).isConnected);
}

let asyncCancelled = true;

function isAsyncCancelled() {
    return asyncCancelled;
}

export function watchForInlineStyles(
    elementStyleDidChange: (element: HTMLElement) => void,
    shadowRootDiscovered: (root: ShadowRoot) => void,
    shadowRootRemoved: (root: ShadowRoot) => void,
): void {
    onShadowRootRemoved = shadowRootRemoved;
    deepWatchForInlineStyles(document, elementStyleDidChange, shadowRootDiscovered);
    iterateShadowHosts(document.documentElement, (host) => {
        deepWatchForInlineStyles(host.shadowRoot!, elementStyleDidChange, shadowRootDiscovered);
    });
}

function deepWatchForInlineStyles(
    root: Document | ShadowRoot,
    elementStyleDidChange: (element: HTMLElement) => void,
    shadowRootDiscovered: (root: ShadowRoot) => void,
): void {
    if (treeObservers.has(root)) {
        treeObservers.get(root)!.disconnect();
        attrObservers.get(root)!.disconnect();
    }

    // ADR 0012: "already discovered" is asked of the engine and of `treeObservers`, not kept in
    // a WeakSet here. Both forget a node when the page removes it, so a node that comes back is
    // discovered again; a WeakSet would have remembered it and left it unthemed for good.
    function discoverNodes(node: Node) {
        getInlineStyleElements(node).forEach((el: HTMLElement) => {
            if (inlineEngine().has(el)) {
                return;
            }
            elementStyleDidChange(el);
        });
        iterateShadowHosts(node, (n) => {
            if (treeObservers.has(n.shadowRoot!)) {
                return;
            }
            shadowRootDiscovered(n.shadowRoot!);
            deepWatchForInlineStyles(n.shadowRoot!, elementStyleDidChange, shadowRootDiscovered);
        });
    }

    const treeObserver = createOptimizedTreeObserver(root, {
        onMinorMutations: (_root, {additions, deletions}) => {
            if (deletions.size > 0) {
                deletions.forEach((removed) => forgetNodes(removed));
                commitInlineStylesThrottled();
            }
            additions.forEach((added) => discoverNodes(added));
            variablesStore.matchVariablesAndDependents();
        },
        onHugeMutations: () => {
            // Too big to diff, so removals are not listed: sweep for them instead.
            sweepDetached();
            commitInlineStylesThrottled();
            discoverNodes(root);
            variablesStore.matchVariablesAndDependents();
        },
    });
    treeObservers.set(root, treeObserver);

    let attemptCount = 0;
    let start: number | null = null;
    const ATTEMPTS_INTERVAL = getDuration({seconds: 10});
    const RETRY_TIMEOUT = getDuration({seconds: 2});
    const MAX_ATTEMPTS_COUNT = 50;
    let cache: MutationRecord[] = [];
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const handleAttributeMutations = throttle((mutations: MutationRecord[]) => {
        const handledTargets = new Set<Node>();
        mutations.forEach((m) => {
            const target = m.target as HTMLElement;
            if (handledTargets.has(target)) {
                return;
            }
            if (INLINE_STYLE_ATTRS.includes(m.attributeName!)) {
                handledTargets.add(target);
                elementStyleDidChange(target);
            }
        });
        variablesStore.matchVariablesAndDependents();
    });
    const attrObserver = new MutationObserver((mutations) => {
        if (timeoutId) {
            cache.push(...mutations);
            return;
        }
        attemptCount++;
        const now = Date.now();
        if (start == null) {
            start = now;
        } else if (attemptCount >= MAX_ATTEMPTS_COUNT) {
            if (now - start < ATTEMPTS_INTERVAL) {
                timeoutId = setTimeout(() => {
                    start = null;
                    attemptCount = 0;
                    timeoutId = null;
                    const attributeCache = cache;
                    cache = [];
                    handleAttributeMutations(attributeCache);
                }, RETRY_TIMEOUT);
                cache.push(...mutations);
                return;
            }
            start = now;
            attemptCount = 1;
        }
        handleAttributeMutations(mutations);
    });
    attrObserver.observe(root, {
        attributes: true,
        // Upstream also watched its own `data-darkreader-inline-*` markers here, because it
        // wrote them and had to notice a page stripping them back off. Nothing writes them now.
        attributeFilter: INLINE_STYLE_ATTRS,
        subtree: true,
    });
    attrObservers.set(root, attrObserver);
}

export function stopWatchingForInlineStyles(): void {
    asyncCancelled = true;
    treeObservers.forEach((o) => o.disconnect());
    attrObservers.forEach((o) => o.disconnect());
    treeObservers.clear();
    attrObservers.clear();
    onShadowRootRemoved = null;
    budgetReported = false;
    commitInlineStylesThrottled.cancel();
    inlineEngine().clear();
}

/**
 * Register an element's inline styling. **Writes nothing to the element.**
 *
 * The signature is upstream's so the call sites in `index.ts` are unchanged. What it does is
 * not: the element is read, its declarations are keyed, and the rules land in a sheet we own.
 * See the file header for what that costs and what it removes.
 */
export function overrideInlineStyle(
    element: HTMLElement,
    theme: Theme,
    ignoreInlineSelectors: string[],
    ignoreImageAnalysisSelectors: string[],
): void {
    currentTheme = theme;
    ignoreImageSelectors = ignoreImageAnalysisSelectors;
    inlineEngine().setIgnoreSelectors(ignoreInlineSelectors);
    if (!element.isConnected) {
        // A removed element must not be registered: nothing would release it again (ADR 0012).
        // Attribute changes are handled on a throttle, so one can arrive after the removal.
        inlineEngine().release(element);
        commitInlineStylesThrottled();
        return;
    }
    inlineEngine().register(element);

    // Upstream fed inline custom properties to the variable store from inside its write path.
    // Kept because it only READS the declaration block — it is how `--darkreader-root-vars`
    // learns about variables the page defined inline.
    if (element.style && element.getAttribute('style')?.includes('--')) {
        variablesStore.addInlineStyleForMatching(element.style);
    }

    // Coalesced to one sheet write per frame: the discovery pass calls this once per element,
    // and `index.ts` commits synchronously at the end of that pass so the first paint is not
    // a frame late.
    commitInlineStylesThrottled();
}
