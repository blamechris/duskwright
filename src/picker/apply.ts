// Apply stored rules for the current page through one slot of the owned sheet (ADR 0008).
//
// Only the `invert` treatment exists so far; the treatment primitives are E5 and degradation
// when a selector stops matching exactly one element is #34. Rules are applied only while the
// theme is active for the site: the engine's clean-up message calls `clearUserRules`, and
// rules are not applied again until the next theme message.

import {acquireSlot, SLOT_BAND} from '../purity/owned-sheet';
import type {OwnedSlot} from '../purity/owned-sheet';
import type {Rule} from '../rules/schema';
import {getRulesForUrl} from '../rules/storage';

let slot: OwnedSlot | null = null;
let themeActive = false;

/**
 * Whether `selector` parses as exactly one plain selector and nothing else.
 *
 * The schema only checks a stored selector's shape, and `insertRule` is lenient: measured in
 * Chromium, `a { background: red; b` followed by ` {}` parses as one rule `a` carrying the
 * stored declaration plus a nested rule, and `@media all { a` parses as an at-rule. Parsing the
 * selector alone into a scratch sheet and requiring a single style rule with no declarations
 * and no nested rules rejects both, so a stored selector cannot contribute declarations or
 * rules of its own. (The check parses `selector {}`, not the emitted rule text; a selector that
 * leaves the real rule empty or malformed is skipped or emits nothing, never foreign CSS.)
 */
export function isPlainSelector(selector: string): boolean {
    try {
        const scratch = new CSSStyleSheet();
        scratch.insertRule(`${selector} {}`);
        if (scratch.cssRules.length !== 1) {
            return false;
        }
        const rule = scratch.cssRules[0];
        if (!(rule instanceof CSSStyleRule) || rule.style.length !== 0) {
            return false;
        }
        const nested = (rule as CSSStyleRule & {cssRules?: CSSRuleList}).cssRules;
        return !nested || nested.length === 0;
    } catch {
        return false;
    }
}

export function buildRuleCss(rule: Rule): string {
    return `${rule.selector} { filter: invert(1) hue-rotate(180deg) !important; }`;
}

function removeSlot(): void {
    slot?.remove();
    slot = null;
}

/** Re-read the rules for this page and rewrite the single `USER_RULES` slot. */
export async function applyUserRules(): Promise<void> {
    const rules = await getRulesForUrl(location.href);
    // The site may have been disabled while storage was being read.
    if (!themeActive) {
        return;
    }
    // The slot is dropped and re-acquired because the engine's teardown empties the owned sheet
    // and forgets its slots, which would leave a stale handle here.
    removeSlot();
    const enabled = rules.filter((rule) => rule.enabled && rule.treatment === 'invert');
    if (enabled.length === 0) {
        return;
    }
    slot = acquireSlot(document, {band: SLOT_BAND.USER_RULES});
    const builder = slot.reset();
    enabled.forEach((rule) => {
        if (!isPlainSelector(rule.selector)) {
            return;
        }
        try {
            builder.insertRule(buildRuleCss(rule), builder.cssRules.length);
        } catch {
            // A stored selector the browser rejects is skipped; the others still apply.
        }
    });
}

/** The theme is on for this site: apply the rules. */
export function onThemeApplied(): void {
    themeActive = true;
    void applyUserRules();
}

/** The theme was torn down for this site: stop applying rules. */
export function clearUserRules(): void {
    themeActive = false;
    removeSlot();
}
