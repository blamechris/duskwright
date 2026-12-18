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
import {isFirefox} from '../utils/platform';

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
} as const;

export type OwnedRoot = Document | ShadowRoot;

export interface SlotOptions {
    band: number;
    /** Document-order anchor within the band. Omit for slots that keep arrival order. */
    anchor?: Node | null;
    /** The grouping rule's prelude, without braces. Defaults to `@media screen`. */
    wrapper?: string;
}

export interface OwnedSlot {
    /**
     * Re-attach the sheet if the page dropped it, empty the slot, and return the grouping rule
     * to write into. Its `cssRules` is the slot's content.
     */
    reset(): CSSBuilder;
    /** The slot's grouping rule, without touching the sheet. */
    readonly builder: CSSBuilder;
    /** Delete the slot's grouping rule. The slot cannot be reused afterwards. */
    remove(): void;
}

interface SlotRecord extends OrderedSlot<Node> {
    rule: CSSGroupingRule;
}

interface OwnedSheet {
    sheet: CSSStyleSheet;
    slots: SlotRecord[];
}

const DEFAULT_WRAPPER = '@media screen';

const sheetsByRoot = new WeakMap<OwnedRoot, OwnedSheet>();
const liveRoots = new Set<WeakRef<OwnedRoot>>();
const ownedSheets = new WeakSet<CSSStyleSheet>();

const getAdoptedSheets: (root: OwnedRoot) => CSSStyleSheet[] = isFirefox ?
    (root) => (root.adoptedStyleSheets as any).wrappedJSObject ?? root.adoptedStyleSheets :
    (root) => root.adoptedStyleSheets;

const constructSheet: () => CSSStyleSheet = isFirefox ?
    () => {
        const pageWindow: any = (window as any).wrappedJSObject ?? window;
        return new pageWindow.CSSStyleSheet();
    } :
    () => new CSSStyleSheet();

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
    return ownedSheets.has(sheet);
}

function getOwned(root: OwnedRoot): OwnedSheet {
    let owned = sheetsByRoot.get(root);
    if (!owned) {
        owned = {sheet: constructSheet(), slots: []};
        sheetsByRoot.set(root, owned);
        ownedSheets.add(owned.sheet);
        liveRoots.add(new WeakRef(root));
    }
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

    const position = findSlotInsertIndex(slots, entry, compareDocumentOrder);
    // Insert before the first slot that follows us, or at the end. The target is that slot's
    // real rule index rather than `position`, so the two cannot drift apart.
    const next = slots[position];
    const nextIndex = next ? indexOfRule(sheet, next.rule) : -1;
    const insertAt = nextIndex >= 0 ? nextIndex : sheet.cssRules.length;
    sheet.insertRule(`${wrapper} {}`, insertAt);
    const rule = sheet.cssRules[insertAt] as CSSGroupingRule;

    const record: SlotRecord = {...entry, rule};
    slots.splice(position, 0, record);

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

/**
 * Teardown. The sheet stays in `adoptedStyleSheets` — removing it would mean splicing the
 * page's array — so it is emptied and disabled instead, and `acquireSlot` re-enables it.
 */
export function releaseOwnedSheets(): void {
    liveRoots.forEach((ref) => {
        const root = ref.deref();
        const owned = root && sheetsByRoot.get(root);
        if (!owned) {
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
