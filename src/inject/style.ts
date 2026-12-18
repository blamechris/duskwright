import type {OwnedSlot} from '../purity/owned-sheet';
import {acquireSlot, SLOT_BAND} from '../purity/owned-sheet';

// Static theme and CSS-filter modes. The rules live in one slot of the document's owned sheet;
// nothing is inserted into the page's tree and no <head> is created. `@media all` keeps the
// rules applying to print as the `<style>` they replace did.
let slot: OwnedSlot | null = null;

export function createOrUpdateStyle(css: string, _type: string): void {
    // removeDynamicTheme() releases every owned slot, so a held one may no longer be seated:
    // take a fresh one each time. Removing a released slot is a no-op.
    slot?.remove();
    slot = acquireSlot(document, {band: SLOT_BAND.MODE, wrapper: '@media all'});
    slot.setText(css);
}

export function removeStyle(): void {
    slot?.remove();
    slot = null;
}
