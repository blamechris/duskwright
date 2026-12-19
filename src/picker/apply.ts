// Apply stored rules for the current page through one slot of the owned sheet (ADR 0008).
//
// Only the `invert` treatment exists so far; the treatment primitives are E5. A rule whose
// selector no longer matches the page the way it did when saved is not applied and is reported
// instead (ADR 0011). Rules are applied only while the theme is active for the site: the
// engine's clean-up message calls `clearUserRules`, and rules are not applied again until the
// next theme message.

import {acquireSlot, SLOT_BAND} from '../purity/owned-sheet';
import type {OwnedSlot} from '../purity/owned-sheet';
import type {Rule} from '../rules/schema';
import {getRulesForUrl, RULE_KEY_PREFIX} from '../rules/storage';

import {classifyMatches, countMatches} from './degradation';
import type {RuleStatus, RuleStatusKind} from './degradation';

let slot: OwnedSlot | null = null;
let themeActive = false;
let readVersion = 0;
let currentUrl: string | null = null;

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

/** Rules read from storage for this page; re-evaluated when the document finishes loading. */
let currentRules: Rule[] = [];
let statuses: RuleStatus[] = [];

/** Per-rule outcome of the last evaluation in this frame. */
export function getRuleStatuses(): RuleStatus[] {
    return statuses;
}

/**
 * Rewrite the `USER_RULES` slot from scratch with exactly the rules that pass the match check.
 * The slot is dropped and re-acquired because the engine's teardown empties the owned sheet and
 * forgets its slots, which would leave a stale handle here.
 */
function evaluateRules(): void {
    if (!themeActive || currentUrl !== location.href) {
        return;
    }
    removeSlot();
    const results = currentRules.map((rule) => {
        if (!isPlainSelector(rule.selector)) {
            return {rule, status: 'invalid' as RuleStatusKind, count: 0};
        }
        const count = countMatches(rule.selector, document);
        if (count === null) {
            return {rule, status: 'invalid' as RuleStatusKind, count: 0};
        }
        return {rule, status: classifyMatches(count, rule.selectorMeta.expectedMatches) as RuleStatusKind, count};
    });
    const passing = results.filter((r) => r.status === 'applied');
    if (passing.length > 0) {
        slot = acquireSlot(document, {band: SLOT_BAND.USER_RULES});
        const builder = slot.reset();
        passing.forEach((result) => {
            try {
                builder.insertRule(buildRuleCss(result.rule), builder.cssRules.length);
            } catch {
                // The browser rejected the rule text; it contributes nothing.
                result.status = 'invalid';
                result.count = 0;
            }
        });
    }
    statuses = results.map(({rule, status, count}) => ({id: rule.id, selector: rule.selector, status, count}));
}

function resetRules(): void {
    currentRules = [];
    statuses = [];
    removeSlot();
}

/** Re-read the rules for this page and evaluate them against the document. */
export async function applyUserRules(): Promise<void> {
    if (!themeActive) {
        return;
    }
    const version = ++readVersion;
    const url = location.href;
    if (currentUrl !== url) {
        resetRules();
        currentUrl = url;
    }

    let rules: Rule[];
    try {
        rules = await getRulesForUrl(url);
    } catch (error) {
        if (version === readVersion && error instanceof Error && error.message === 'Extension context invalidated.') {
            clearUserRules();
        }
        return;
    }
    // A newer refresh or teardown may have superseded this storage read.
    if (version !== readVersion || url !== location.href) {
        return;
    }
    currentRules = rules.filter((rule) => rule.enabled && rule.treatment === 'invert');
    if (document.readyState !== 'loading') {
        evaluateRules();
    }
}

function refreshRules(): void {
    void applyUserRules();
}

function onStorageChange(changes: Record<string, chrome.storage.StorageChange>, area: string): void {
    if (area === 'local' && Object.keys(changes).some((key) => key.startsWith(RULE_KEY_PREFIX))) {
        refreshRules();
    }
}

/** The theme is on for this site: watch and apply the rules. */
export function onThemeApplied(): void {
    if (!themeActive) {
        themeActive = true;
        try {
            chrome.storage.onChanged.addListener(onStorageChange);
        } catch {
            // The extension context may already have been invalidated.
            clearUserRules();
            return;
        }
        window.navigation?.addEventListener('currententrychange', refreshRules);
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', evaluateRules, {once: true});
        }
        window.addEventListener('load', evaluateRules);
    }
    refreshRules();
}

/** The theme was torn down for this site: stop watching and applying rules. */
export function clearUserRules(): void {
    if (!themeActive) {
        return;
    }
    themeActive = false;
    readVersion++;
    currentUrl = null;
    resetRules();
    window.navigation?.removeEventListener('currententrychange', refreshRules);
    document.removeEventListener('DOMContentLoaded', evaluateRules);
    window.removeEventListener('load', evaluateRules);
    try {
        chrome.storage.onChanged.removeListener(onStorageChange);
    } catch {
        // An invalidated extension context can no longer deliver storage changes.
    }
}
