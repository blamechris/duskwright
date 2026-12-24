// Rule persistence in chrome.storage.local only. Rules are never written to
// chrome.storage.sync (too small for a rule set; sync is for global settings).
//
// Each rule lives under its own key, `duskwright.rule.<id>`. Saving one rule
// writes one key, so two tabs saving different rules at the same time cannot
// overwrite each other: there is no shared read-modify-write of a rule list and
// therefore no lock. Nothing here is cached in memory; every call reads storage,
// because a service worker can be restarted at any time.
import {migrate, validateRule} from './schema';
import type {Rule} from './schema';
import {ruleMatchesUrl} from './scope';

export const RULE_KEY_PREFIX = 'duskwright.rule.';

export interface InvalidRecord {
    key: string;
    reason: string;
}

export interface LoadedRules {
    rules: Rule[];
    /** Stored records that failed validation; they are left in storage untouched. */
    invalid: InvalidRecord[];
}

export function ruleKey(id: string): string {
    return RULE_KEY_PREFIX + id;
}

/** Validates then writes one rule. Throws if the rule is invalid; nothing is written then. */
export async function saveRule(rule: Rule): Promise<void> {
    const result = validateRule(rule);
    if (!result.ok) {
        throw new Error(`Invalid rule: ${result.reason}`);
    }
    await chrome.storage.local.set({[ruleKey(result.rule.id)]: result.rule});
}

/** Reads and validates every stored rule. A bad record is reported, never thrown. */
export async function getRules(): Promise<LoadedRules> {
    const all = await chrome.storage.local.get(null);
    const rules: Rule[] = [];
    const invalid: InvalidRecord[] = [];
    for (const [key, record] of Object.entries(all)) {
        if (!key.startsWith(RULE_KEY_PREFIX)) {
            continue;
        }
        const result = migrate(record);
        if (result.ok && key !== ruleKey(result.rule.id)) {
            invalid.push({key, reason: 'record id does not match its storage key'});
        } else if (result.ok) {
            rules.push(result.rule);
        } else {
            invalid.push({key, reason: result.reason});
        }
    }
    return {rules, invalid};
}

/** Valid rules whose scope contains `url`, enabled or not. */
export async function getRulesForUrl(url: string): Promise<Rule[]> {
    const {rules} = await getRules();
    return rules.filter((rule) => ruleMatchesUrl(rule, url));
}

export async function deleteRule(id: string): Promise<void> {
    await chrome.storage.local.remove(ruleKey(id));
}

/**
 * Flips `enabled` on a stored rule. Returns false, writing nothing, when the record is missing
 * or no longer validates. Touches only that rule's key.
 */
export async function setRuleEnabled(id: string, enabled: boolean): Promise<boolean> {
    const key = ruleKey(id);
    const stored = (await chrome.storage.local.get(key))[key];
    const result = migrate(stored);
    if (!result.ok || result.rule.id !== id) {
        return false;
    }
    await chrome.storage.local.set({[key]: {...result.rule, enabled}});
    return true;
}
