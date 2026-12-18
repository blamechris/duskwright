// ADR 0008 D-B. Pure ordering logic for the slots of an owned sheet.
//
// Every slot is one top-level grouping rule, so "where does this slot go" is one number: the
// index at which to insert its rule. That number is a function of the slots already present
// and a comparison, and it is kept free of the DOM so it can be unit-tested directly.

/** What the ordering needs to know about a slot. */
export interface OrderedSlot<Anchor> {
    /** Cascade band. Lower bands come earlier in the sheet and therefore lose ties. */
    band: number;
    /** Optional document-order anchor. Slots without one keep insertion order within a band. */
    anchor: Anchor | null;
}

/**
 * Compare two anchors in document order: negative when `a` precedes `b`, positive when it
 * follows, zero when they cannot be ordered (for example, different trees).
 */
export type AnchorComparator<Anchor> = (a: Anchor, b: Anchor) => number;

export function compareSlots<Anchor>(
    a: OrderedSlot<Anchor>,
    b: OrderedSlot<Anchor>,
    compareAnchors: AnchorComparator<Anchor>,
): number {
    if (a.band !== b.band) {
        return a.band - b.band;
    }
    if (a.anchor !== null && b.anchor !== null) {
        return compareAnchors(a.anchor, b.anchor);
    }
    return 0;
}

/**
 * The index at which `entry` belongs among `slots`, which must already be in order.
 *
 * Ties go AFTER existing slots, so slots that compare equal keep the order they arrived in.
 * Scans from the end: the common case is appending in document order.
 */
export function findSlotInsertIndex<Anchor>(
    slots: ReadonlyArray<OrderedSlot<Anchor>>,
    entry: OrderedSlot<Anchor>,
    compareAnchors: AnchorComparator<Anchor>,
): number {
    let index = slots.length;
    while (index > 0 && compareSlots(slots[index - 1], entry, compareAnchors) > 0) {
        index--;
    }
    return index;
}
