// ADR 0008. One constructed stylesheet that we own per DocumentOrShadowRoot, divided into slots.
//
// The page never sees a node of ours: the sheet is appended once to `adoptedStyleSheets` and
// every logical style lives inside it as ONE top-level grouping rule (a "slot"). Ordering among
// slots is the index of their grouping rule, so inserting a slot is a single `insertRule` on a
// sheet we own, and nothing here ever reassigns or splices the page's array.
//
// Slots are ordered by `band` first (see SLOT_BAND), then by the document position of an
// optional anchor node. Dynamic-theme sync styles use SLOT_BAND.SYNC anchored on the page
// style they shadow, so a page `<style>` inserted before an existing one gets its slot before.

import type {CSSBuilder} from '../inject/dynamic-theme/stylesheet-modifier';
import {logWarn} from '../inject/utils/log';
import {isFirefox} from '../utils/platform';

import {splitRules} from './base-split';
import {findSlotInsertIndex} from './slot-order';
import type {OrderedSlot} from './slot-order';

/** Cascade bands, top to bottom of the owned sheet. Later bands win ties. */
export const SLOT_BAND = {
    BASE_NORMAL: 10,
    BASE_IMPORTANT: 20,
    INVERT: 30,
    INLINE: 40,
    VARIABLES: 50,
    ROOT_VARS: 60,
    SYNC: 70,
    OVERRIDE: 80,
    USER_RULES: 85,
    /** Static and CSS-filter modes. They never run alongside the dynamic engine, so this only fixes the slot's place. */
    MODE: 90,
} as const;

export type OwnedRoot = Document | ShadowRoot;

export interface SlotOptions {
    band: number;
    /** Document-order anchor within the band. Omit for slots that keep arrival order. */
    anchor?: Node | null;
    /** The grouping rule's prelude, without braces. Defaults to `@media screen`. */
    wrapper?: string;
    /** A name to find the slot's CSS by, for exports (`getSlotCSS`). */
    label?: string;
}

export interface OwnedSlot {
    /**
     * Re-attach the sheet if the page dropped it, empty the slot, and return the grouping rule
     * to write into. Its `cssRules` is the slot's content.
     */
    reset(): CSSBuilder;
    /** The slot's grouping rule, without touching the sheet. */
    readonly builder: CSSBuilder;
    /**
     * Replace the slot's content with the rules parsed from `css`. The grouping rule keeps its
     * place; a rule the browser rejects is skipped, as a `<style>` would drop it.
     */
    setText(css: string): void;
    /**
     * Re-seat the slot at the index its anchor's current document position calls for, carrying
     * its rules with it. The old rule is deleted only after the new one is in place, so the
     * override is never absent from the sheet.
     */
    move(): void;
    /** Delete the slot's grouping rule. The slot cannot be reused afterwards. */
    remove(): void;
}

interface SlotRecord extends OrderedSlot<Node> {
    rule: CSSGroupingRule;
    label: string | null;
}

interface OwnedSheet {
    sheet: CSSStyleSheet;
    slots: SlotRecord[];
    ref: WeakRef<OwnedRoot>;
}

const DEFAULT_WRAPPER = '@media screen';

// The content scripts of one extension share the isolated world's `window` but not their module
// state. `fallback.ts` is its own bundle and writes into the same document sheet the engine
// later uses, so the sheet itself is registered on a global both bundles reach (ADR 0008 D-D).
interface SharedRegistry {
    byRoot: WeakMap<OwnedRoot, CSSStyleSheet>;
    sheets: WeakSet<CSSStyleSheet>;
}

declare global {
    interface Window {
        __duskwrightOwnedSheets?: SharedRegistry;
        /** Set by the early fallback content script; the engine removes it once it has its own. */
        __duskwrightFallback?: {remove(): void};
    }
}

function registry(): SharedRegistry {
    return window.__duskwrightOwnedSheets ??= {byRoot: new WeakMap(), sheets: new WeakSet()};
}

const sheetsByRoot = new WeakMap<OwnedRoot, OwnedSheet>();
const liveRoots = new Set<WeakRef<OwnedRoot>>();

const getAdoptedSheets: (root: OwnedRoot) => CSSStyleSheet[] = isFirefox ?
    (root) => (root.adoptedStyleSheets as any).wrappedJSObject ?? root.adoptedStyleSheets :
    (root) => root.adoptedStyleSheets;

const constructSheet: () => CSSStyleSheet = isFirefox ?
    () => {
        const pageWindow: any = (window as any).wrappedJSObject ?? window;
        return new pageWindow.CSSStyleSheet();
    } :
    () => new CSSStyleSheet();

/** Parse `css` the way a `<style>` would, in a scratch sheet that is never attached. */
function parseRules(css: string): CSSRuleList {
    const scratch = constructSheet();
    scratch.replaceSync(css);
    return scratch.cssRules;
}

function compareDocumentOrder(a: Node, b: Node): number {
    if (a === b) {
        return 0;
    }
    const position = a.compareDocumentPosition(b);
    if (position & Node.DOCUMENT_POSITION_DISCONNECTED) {
        return 0;
    }
    return position & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
}

/** Is this sheet one of ours? Page-sheet walkers use it to skip our output. */
export function isOwnedSheet(sheet: CSSStyleSheet): boolean {
    return registry().sheets.has(sheet);
}

function getOwned(root: OwnedRoot): OwnedSheet {
    let owned = sheetsByRoot.get(root);
    if (!owned) {
        const shared = registry();
        let sheet = shared.byRoot.get(root);
        if (!sheet) {
            sheet = constructSheet();
            shared.byRoot.set(root, sheet);
            shared.sheets.add(sheet);
        }
        owned = {sheet, slots: [], ref: new WeakRef(root)};
        sheetsByRoot.set(root, owned);
    }
    liveRoots.add(owned.ref);
    return owned;
}

function attach(root: OwnedRoot, owned: OwnedSheet): void {
    owned.sheet.disabled = false;
    const adopted = getAdoptedSheets(root);
    if (!adopted.includes(owned.sheet)) {
        adopted.push(owned.sheet);
    }
}

/**
 * Re-append our sheet if the page reassigned the array and dropped it. A no-op for a root that
 * has no owned sheet, so it is safe to call from anywhere that observes the array changing.
 */
export function reattachOwnedSheet(root: OwnedRoot): void {
    const owned = sheetsByRoot.get(root);
    if (owned && owned.slots.length > 0) {
        attach(root, owned);
    }
}

function indexOfRule(sheet: CSSStyleSheet, rule: CSSRule): number {
    return Array.prototype.indexOf.call(sheet.cssRules, rule);
}

export function acquireSlot(root: OwnedRoot, options: SlotOptions): OwnedSlot {
    const owned = getOwned(root);
    const {sheet, slots} = owned;
    const wrapper = options.wrapper ?? DEFAULT_WRAPPER;
    const entry = {band: options.band, anchor: options.anchor ?? null};

    attach(root, owned);

    // Insert before the first slot that follows us, or at the end. The target is that slot's
    // real rule index rather than its position in `slots`, so the two cannot drift apart.
    function place(text: string, record: Pick<SlotRecord, 'band' | 'anchor'>): {position: number; rule: CSSGroupingRule} {
        const position = findSlotInsertIndex(slots, record, compareDocumentOrder);
        const next = slots[position];
        const nextIndex = next ? indexOfRule(sheet, next.rule) : -1;
        const insertAt = nextIndex >= 0 ? nextIndex : sheet.cssRules.length;
        sheet.insertRule(text, insertAt);
        return {position, rule: sheet.cssRules[insertAt] as CSSGroupingRule};
    }

    const placed = place(`${wrapper} {}`, entry);
    const record: SlotRecord = {...entry, rule: placed.rule, label: options.label ?? null};
    slots.splice(placed.position, 0, record);

    return {
        get builder() {
            return record.rule as unknown as CSSBuilder;
        },
        reset() {
            attach(root, owned);
            for (let i = record.rule.cssRules.length - 1; i >= 0; i--) {
                record.rule.deleteRule(i);
            }
            return record.rule as unknown as CSSBuilder;
        },
        setText(css) {
            attach(root, owned);
            const rules = parseRules(css);
            const target = record.rule;
            for (let i = target.cssRules.length - 1; i >= 0; i--) {
                target.deleteRule(i);
            }
            for (let i = 0; i < rules.length; i++) {
                try {
                    target.insertRule(rules[i].cssText, target.cssRules.length);
                } catch (err) {
                    logWarn('Owned sheet rejected a rule', rules[i].cssText, err);
                }
            }
        },
        move() {
            const at = slots.indexOf(record);
            if (at < 0) {
                return;
            }
            attach(root, owned);
            slots.splice(at, 1);
            const old = record.rule;
            let moved: {position: number; rule: CSSGroupingRule};
            try {
                moved = place(old.cssText, record);
            } catch {
                // The rules did not survive a re-parse; seat an empty slot and let the caller re-render.
                moved = place(`${wrapper} {}`, record);
            }
            const oldAt = indexOfRule(sheet, old);
            if (oldAt >= 0) {
                sheet.deleteRule(oldAt);
            }
            record.rule = moved.rule;
            slots.splice(moved.position, 0, record);
        },
        remove() {
            const at = slots.indexOf(record);
            if (at < 0) {
                return;
            }
            slots.splice(at, 1);
            const ruleAt = indexOfRule(sheet, record.rule);
            if (ruleAt >= 0) {
                sheet.deleteRule(ruleAt);
            }
        },
    };
}

/** The rules currently held by the slots of a band, in sheet order. */
export function getSlotRules(root: OwnedRoot, band: number): CSSRule[] {
    const owned = sheetsByRoot.get(root);
    const rules: CSSRule[] = [];
    owned?.slots.forEach((slot) => {
        if (slot.band === band) {
            rules.push(...Array.from(slot.rule.cssRules));
        }
    });
    return rules;
}

/** The CSS held by the slots carrying `label`, in sheet order. */
export function getSlotCSS(root: OwnedRoot, label: string): string {
    const owned = sheetsByRoot.get(root);
    const parts: string[] = [];
    owned?.slots.forEach((slot) => {
        if (slot.label === label) {
            parts.push(Array.from(slot.rule.cssRules).map((rule) => rule.cssText).join('\n'));
        }
    });
    return parts.filter(Boolean).join('\n');
}

/**
 * Teardown. The sheet stays in `adoptedStyleSheets` — removing it would mean splicing the
 * page's array — so it is emptied and disabled instead, and `acquireSlot` re-enables it.
 */
export function releaseOwnedSheets(): void {
    liveRoots.forEach((ref) => {
        const root = ref.deref();
        const owned = root && sheetsByRoot.get(root);
        if (!owned) {
            // The root was collected: nothing to clear, and nothing to keep tracking.
            liveRoots.delete(ref);
            return;
        }
        for (let i = owned.sheet.cssRules.length - 1; i >= 0; i--) {
            owned.sheet.deleteRule(i);
        }
        owned.slots.length = 0;
        owned.sheet.disabled = true;
    });
}

/** What the engine's text writers need from a stylesheet-like target: somewhere to put CSS text. */
export interface TextSink {
    textContent: string | null;
}

/** A slot written as text, the way upstream wrote a `<style>`'s `textContent`. */
export interface TextSlot extends TextSink {
    /** The slot's grouping rule, or null for a split slot that spans two. */
    readonly builder: CSSBuilder | null;
    remove(): void;
}

export function acquireTextSlot(root: OwnedRoot, options: SlotOptions): TextSlot {
    const slot = acquireSlot(root, options);
    let text = '';
    return {
        get textContent() {
            return text;
        },
        set textContent(css: string | null) {
            text = css ?? '';
            slot.setText(text);
        },
        get builder() {
            return slot.builder;
        },
        remove: () => slot.remove(),
    };
}

/**
 * The fallback, user-agent and text styles (ADR 0008 D-C): normal declarations in
 * `@layer duskwright-base`, `!important` declarations in an unlayered slot before the sync slots.
 */
export function acquireBaseSlots(root: OwnedRoot, label?: string): TextSlot {
    const normalSlot = acquireSlot(root, {band: SLOT_BAND.BASE_NORMAL, wrapper: '@layer duskwright-base', label});
    const importantSlot = acquireSlot(root, {band: SLOT_BAND.BASE_IMPORTANT, label});
    let text = '';
    return {
        get textContent() {
            return text;
        },
        set textContent(css: string | null) {
            text = css ?? '';
            const split = splitRules(parseRules(text));
            // The layered half keeps the `media="screen"` the upstream `<style>` carried.
            normalSlot.setText(split.normal ? `@media screen {\n${split.normal}\n}` : '');
            importantSlot.setText(split.important);
        },
        builder: null,
        remove() {
            normalSlot.remove();
            importantSlot.remove();
        },
    };
}

/** For `fallback.ts`: publish a handle the engine can use to take the early fallback away. */
export function registerFallback(base: TextSlot): void {
    window.__duskwrightFallback = {
        remove() {
            base.remove();
            delete window.__duskwrightFallback;
        },
    };
}

/** Remove the early fallback's slots, if `fallback.ts` made any. */
export function removeFallback(): void {
    window.__duskwrightFallback?.remove();
}

export function hasFallback(): boolean {
    return window.__duskwrightFallback !== undefined;
}
