import {compareSlots, findSlotInsertIndex} from '../../../src/purity/slot-order';
import type {OrderedSlot} from '../../../src/purity/slot-order';

// Anchors are plain numbers standing in for document positions: smaller means earlier in the
// document. The real comparator is `compareDocumentPosition`, which is a browser concern and is
// covered by the runtime-insert and runtime-move specs in
// tests/purity/sheet-slots.spec.ts; what is asserted here is the index arithmetic.
type Slot = OrderedSlot<number> & {name: string};
const byNumber = (a: number, b: number) => a - b;

const slot = (name: string, band: number, anchor: number | null = null): Slot => ({name, band, anchor});

/** Insert as the owned sheet does, and return the resulting order of names. */
function insertAll(entries: Slot[]): string[] {
    const slots: Slot[] = [];
    for (const entry of entries) {
        slots.splice(findSlotInsertIndex(slots, entry, byNumber), 0, entry);
    }
    return slots.map((s) => s.name);
}

describe('findSlotInsertIndex', () => {
    it('appends to an empty list', () => {
        expect(findSlotInsertIndex([], slot('a', 70, 1), byNumber)).toBe(0);
    });

    it('appends when arriving in document order', () => {
        expect(insertAll([slot('a', 70, 1), slot('b', 70, 2), slot('c', 70, 3)])).toEqual(['a', 'b', 'c']);
    });

    it('inserts a style that precedes an existing one before it', () => {
        // The case the owned sheet exists to get right: a page <style> inserted before one we
        // already manage must land before it, not at the end.
        expect(insertAll([slot('b', 70, 2), slot('d', 70, 4), slot('c', 70, 3), slot('a', 70, 1)]))
            .toEqual(['a', 'b', 'c', 'd']);
    });

    it('returns the index, not just the order', () => {
        const slots = [slot('a', 70, 1), slot('c', 70, 3), slot('d', 70, 4)];
        expect(findSlotInsertIndex(slots, slot('b', 70, 2), byNumber)).toBe(1);
        expect(findSlotInsertIndex(slots, slot('z', 70, 9), byNumber)).toBe(3);
        expect(findSlotInsertIndex(slots, slot('z', 70, 0), byNumber)).toBe(0);
    });

    it('orders bands before anchors', () => {
        expect(insertAll([
            slot('override', 80),
            slot('sync-late', 70, 9),
            slot('base', 10),
            slot('sync-early', 70, 1),
            slot('invert', 30),
        ])).toEqual(['base', 'invert', 'sync-early', 'sync-late', 'override']);
    });

    it('keeps arrival order for slots without an anchor in the same band', () => {
        expect(insertAll([slot('x', 30), slot('y', 30), slot('z', 30)])).toEqual(['x', 'y', 'z']);
    });

    it('puts a tie after the slots already present', () => {
        expect(insertAll([slot('first', 70, 5), slot('second', 70, 5)])).toEqual(['first', 'second']);
    });

    it('treats an unorderable pair as a tie instead of reordering', () => {
        // compareDocumentPosition reports disconnected nodes as unordered; the comparator maps
        // that to 0, and the slot must simply go last.
        const never = () => 0;
        const slots = [slot('a', 70, 1), slot('b', 70, 2)];
        expect(findSlotInsertIndex(slots, slot('c', 70, 3), never)).toBe(2);
    });
});

describe('compareSlots', () => {
    it('is decided by band when bands differ, whatever the anchors', () => {
        expect(compareSlots(slot('a', 10, 99), slot('b', 20, 1), byNumber)).toBeLessThan(0);
        expect(compareSlots(slot('a', 80, 1), slot('b', 70, 99), byNumber)).toBeGreaterThan(0);
    });

    it('falls back to anchors within a band, and to a tie when one is missing', () => {
        expect(compareSlots(slot('a', 70, 1), slot('b', 70, 2), byNumber)).toBeLessThan(0);
        expect(compareSlots(slot('a', 70, 2), slot('b', 70, 1), byNumber)).toBeGreaterThan(0);
        expect(compareSlots(slot('a', 70, 1), slot('b', 70, null), byNumber)).toBe(0);
    });
});
