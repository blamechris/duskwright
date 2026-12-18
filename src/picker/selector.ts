// Selector generation for the element picker (ARCHITECTURE.md section 2, ADR 0010).
//
// The picker cannot tag an element, so it addresses one with a CSS selector that goes into a
// rule in our own sheet. This module only READS the page: it calls `querySelectorAll`,
// `getAttribute`, `classList` and `getRootNode`, and never sets or removes anything on a page
// element.
//
// Every candidate is checked by evaluating it against `root` and requiring that it match the
// target and nothing else. A selector that is merely plausible is never returned as a unique pick.

import type {SelectorStrategy} from '../rules/schema';
import {escapeCSSString} from '../purity/inline/keys';

export interface GeneratedSelector {
    selector: string;
    strategy: SelectorStrategy;
    /** 0-1. See `CONFIDENCE` and ADR 0010. */
    confidence: number;
    /** The number of elements `selector` matched in `root` when it was generated. */
    expectedMatches: number;
}

type Root = Document | ShadowRoot;

/**
 * Confidence by strategy. `id` > `attr` > `class` > `structural`, and every structural score is
 * below every class score (ADR 0010).
 */
export const CONFIDENCE = {
    id: 0.95,
    attr: 0.85,
    class: 0.65,
    /** Structural starts here and loses `STRUCTURAL_PER_LEVEL` for each path segment. */
    structuralBase: 0.5,
    structuralPerLevel: 0.04,
    structuralFloor: 0.1,
} as const;

export function structuralConfidence(depth: number): number {
    const score = CONFIDENCE.structuralBase - CONFIDENCE.structuralPerLevel * depth;
    return Math.max(CONFIDENCE.structuralFloor, Math.round(score * 100) / 100);
}

// ---------------------------------------------------------------------------------------
// Escaping

/**
 * `CSS.escape` as specified by CSSOM, for environments without it (jsdom). Exported so a
 * browser test can compare it with the native one.
 */
export function cssEscapeFallback(value: string): string {
    const string = String(value);
    const length = string.length;
    let result = '';
    const first = string.charCodeAt(0);
    if (length === 1 && first === 0x2d) {
        return `\\${string}`;
    }
    for (let i = 0; i < length; i++) {
        const unit = string.charCodeAt(i);
        if (unit === 0) {
            result += '�';
        } else if (
            (unit >= 0x1 && unit <= 0x1f) || unit === 0x7f ||
            (i === 0 && unit >= 0x30 && unit <= 0x39) ||
            (i === 1 && unit >= 0x30 && unit <= 0x39 && first === 0x2d)
        ) {
            result += `\\${unit.toString(16)} `;
        } else if (
            unit >= 0x80 || unit === 0x2d || unit === 0x5f ||
            (unit >= 0x30 && unit <= 0x39) ||
            (unit >= 0x41 && unit <= 0x5a) ||
            (unit >= 0x61 && unit <= 0x7a)
        ) {
            result += string.charAt(i);
        } else {
            result += `\\${string.charAt(i)}`;
        }
    }
    return result;
}

/** Escape an identifier: native `CSS.escape` when the environment has it, else the fallback. */
export function cssEscape(value: string): string {
    const native = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape : null;
    return native ? native.call(CSS, value) : cssEscapeFallback(value);
}

function attrSelector(name: string, value: string): string {
    return `[${cssEscape(name)}="${escapeCSSString(value)}"]`;
}

// ---------------------------------------------------------------------------------------
// Stability filters

const GENERATED_SHAPE = /\d{4,}|[a-f0-9]{8,}/i;
// `ember12`, and React `useId` output (`:r1:`, `radix-:r5:`).
const GENERATED_ID_EXTRA = [/^ember\d+$/i, /:r[0-9a-z]+:/i];

/** False for ids that are generated per render or per deploy. A year such as `2024` is rejected too. */
export function isStableId(id: string): boolean {
    if (id === '' || /\s/.test(id)) {
        return false;
    }
    return !GENERATED_SHAPE.test(id) && !GENERATED_ID_EXTRA.some((p) => p.test(id));
}

const GENERATED_CLASS = [
    GENERATED_SHAPE,
    // emotion: `css-1a2b3c`, `css-late99`, `css-1a2b3c-Button`, `emotion-4k2j1h`
    /^(css|emotion)-[a-z0-9]+(-\w+)?$/i,
    // styled-components component id: `sc-bdVaJa`
    /^sc-[a-z0-9]{5,}$/i,
    // CSS-modules-style hashes: `_1x2y3z`, `Button_primary__3xK9d`, `a__b___1a2b3`
    /^_[a-z0-9]{5,}$/i,
    /_{2,3}(?=[\w-]*\d)[\w-]{5,}$/,
    // styled-jsx, svelte scoped classes
    /^jsx-\d+$/,
    /^svelte-[a-z0-9]+$/i,
];

// Classes that describe transient state; a rule anchored on one stops matching when it toggles.
const STATE_CLASS = /^(active|selected|open|opened|closed|hover|focus|focused|disabled|checked|show|shown|hidden|visible|expanded|collapsed|loading|current)$|^(is|has)-/i;

/** False for hashed CSS-in-JS class names and transient state classes. */
export function isStableClass(name: string): boolean {
    return name !== '' && !GENERATED_CLASS.some((p) => p.test(name)) && !STATE_CLASS.test(name);
}

const MAX_ARIA_LABEL = 80;

function isStableAttrValue(attr: string, value: string): boolean {
    if (value.trim() === '') {
        return false;
    }
    if (attr === 'aria-label') {
        // Human text: digits in it are not a sign of generation, but long labels are fragile.
        return value.length <= MAX_ARIA_LABEL;
    }
    return !GENERATED_SHAPE.test(value);
}

// ---------------------------------------------------------------------------------------
// Verification

function matchCount(root: Root, selector: string, el: Element): {count: number; hit: boolean} | null {
    let found: NodeListOf<Element>;
    try {
        found = root.querySelectorAll(selector);
    } catch {
        return null;
    }
    let hit = false;
    for (let i = 0; i < found.length; i++) {
        if (found[i] === el) {
            hit = true;
            break;
        }
    }
    return {count: found.length, hit};
}

function isUnique(root: Root, selector: string, el: Element): boolean {
    const m = matchCount(root, selector, el);
    return m !== null && m.hit && m.count === 1;
}

// ---------------------------------------------------------------------------------------
// Strategies 1-3: candidates for one element, in preference order

const SEMANTIC_ATTRS = ['data-testid', 'role', 'aria-label', 'name'] as const;
const MAX_CLASSES_COMBINED = 3;

function tagOf(el: Element): string {
    return cssEscape(el.localName);
}

function idCandidate(el: Element): string | null {
    const id = el.getAttribute('id');
    return id !== null && isStableId(id) ? `#${cssEscape(id)}` : null;
}

function attrCandidates(el: Element): string[] {
    const tag = tagOf(el);
    const present: string[] = [];
    for (const name of SEMANTIC_ATTRS) {
        const value = el.getAttribute(name);
        if (value !== null && isStableAttrValue(name, value)) {
            present.push(attrSelector(name, value));
        }
    }
    const out: string[] = [];
    for (const sel of present) {
        out.push(sel);
    }
    for (const sel of present) {
        out.push(`${tag}${sel}`);
    }
    if (present.length > 1) {
        out.push(present.join(''), `${tag}${present.join('')}`);
    }
    return out;
}

function classCandidates(el: Element): string[] {
    const tag = tagOf(el);
    const classes = Array.from(el.classList).filter(isStableClass).map((c) => `.${cssEscape(c)}`);
    const out: string[] = [];
    for (const sel of classes) {
        out.push(sel);
    }
    for (const sel of classes) {
        out.push(`${tag}${sel}`);
    }
    if (classes.length > 1) {
        const combined = classes.slice(0, MAX_CLASSES_COMBINED).join('');
        out.push(combined, `${tag}${combined}`);
    }
    return out;
}

type Addressed = {selector: string; strategy: Exclude<SelectorStrategy, 'structural'>};

/** The first candidate from strategies 1-3 that is verified unique in `root`, or null. */
function addressUniquely(root: Root, el: Element): Addressed | null {
    const id = idCandidate(el);
    if (id !== null && isUnique(root, id, el)) {
        return {selector: id, strategy: 'id'};
    }
    for (const selector of attrCandidates(el)) {
        if (isUnique(root, selector, el)) {
            return {selector, strategy: 'attr'};
        }
    }
    for (const selector of classCandidates(el)) {
        if (isUnique(root, selector, el)) {
            return {selector, strategy: 'class'};
        }
    }
    return null;
}

// ---------------------------------------------------------------------------------------
// Strategy 4: structural path

function nthChildSegment(el: Element): string {
    let index = 1;
    for (let s = el.previousElementSibling; s !== null; s = s.previousElementSibling) {
        index++;
    }
    return `${tagOf(el)}:nth-child(${index})`;
}

function structural(root: Root, el: Element): GeneratedSelector {
    const isDocument = root.nodeType === 9;
    const rootElement = isDocument ? (root as Document).documentElement : null;

    if (el === rootElement) {
        return {selector: ':root', strategy: 'structural', confidence: structuralConfidence(0), expectedMatches: 1};
    }

    const segments: string[] = [];
    let anchor: string | null = null;
    let node: Element | null = el;
    while (node !== null && node !== rootElement) {
        segments.unshift(nthChildSegment(node));
        const parent: Element | null = node.parentElement;
        if (parent === null || parent === rootElement) {
            node = null;
            break;
        }
        const hit = addressUniquely(root, parent);
        if (hit !== null) {
            anchor = hit.selector;
            break;
        }
        node = parent;
    }

    const path = segments.join(' > ');
    const head = anchor ?? (isDocument ? ':root' : null);
    const selector = head === null ? path : `${head} > ${path}`;
    const m = matchCount(root, selector, el);
    return {
        selector,
        strategy: 'structural',
        confidence: structuralConfidence(segments.length),
        // `m` is null only if the engine rejects a selector this module built; 1 would then be
        // an unverified claim, so surface it instead.
        expectedMatches: m === null ? 0 : m.count,
    };
}

// ---------------------------------------------------------------------------------------

function defaultRoot(el: Element): Root {
    const r = el.getRootNode();
    return r.nodeType === 9 || r.nodeType === 11 ? (r as Root) : el.ownerDocument;
}

/**
 * A selector for `el`, evaluated against `root` (default: the document or shadow root that
 * contains `el`). Throws if `el` is not inside `root`.
 *
 * Strategies run in order (id, semantic attributes, class combination, nth-child path) and
 * the first candidate matching exactly `el` wins. `expectedMatches` is the count measured with
 * `root.querySelectorAll`; it is 1 for every pick except a structural fallback in a shadow
 * root whose top-level path repeats in a nested element, where it is the larger measured count.
 */
export function generateSelector(el: Element, root: Root = defaultRoot(el)): GeneratedSelector {
    if (!root.contains(el)) {
        throw new Error('generateSelector: element is not inside the given root');
    }
    const hit = addressUniquely(root, el);
    if (hit !== null) {
        return {
            selector: hit.selector,
            strategy: hit.strategy,
            confidence: CONFIDENCE[hit.strategy],
            expectedMatches: 1,
        };
    }
    return structural(root, el);
}
