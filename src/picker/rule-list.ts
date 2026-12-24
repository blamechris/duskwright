// Pure helpers for the popup's saved-rule section (no DOM, no chrome.*).

import type {Rule} from '../rules/schema';
import {ruleMatchesUrl} from '../rules/scope';

import type {RuleStatus} from './degradation';

const REASONS: Record<string, string> = {
    'no-match': 'matches nothing on this page',
    'over-match': 'matches more elements than when it was saved',
    'invalid': 'is not a usable selector',
};

const KNOWN_STATUSES: readonly string[] = ['applied', 'no-match', 'over-match', 'invalid'];
const MAX_STATUSES = 200;
export const MAX_SELECTOR_SHOWN = 200;

/** Keeps only well-formed status entries, bounded in count and selector length. */
export function sanitizeStatuses(reply: unknown): RuleStatus[] {
    if (!Array.isArray(reply)) {
        return [];
    }
    const out: RuleStatus[] = [];
    for (const entry of reply) {
        if (out.length >= MAX_STATUSES) {
            break;
        }
        if (entry && typeof entry === 'object' && typeof entry.id === 'string' && typeof entry.selector === 'string'
            && typeof entry.status === 'string' && KNOWN_STATUSES.includes(entry.status)) {
            out.push({
                id: entry.id,
                selector: entry.selector.slice(0, MAX_SELECTOR_SHOWN),
                status: entry.status,
                count: typeof entry.count === 'number' ? entry.count : 0,
            });
        }
    }
    return out;
}

export function degradedRules(statuses: RuleStatus[]): RuleStatus[] {
    return statuses.filter((s) => s.status !== 'applied');
}

export function noticeHeading(count: number): string {
    return `${count} saved rule${count === 1 ? '' : 's'} no longer match${count === 1 ? 'es' : ''} this page`;
}

export function reasonText(status: RuleStatus['status']): string {
    return Object.prototype.hasOwnProperty.call(REASONS, status) ? REASONS[status] : status;
}

/** The rules to list: those whose scope contains `url`, or every rule, newest first. */
export function rulesToShow(rules: Rule[], url: string, allSites: boolean): Rule[] {
    const shown = allSites ? rules : rules.filter((rule) => ruleMatchesUrl(rule, url));
    return [...shown].sort((a, b) => b.createdAt - a.createdAt);
}

/** Short text for where a rule applies. */
export function scopeText(rule: Rule): string {
    return rule.scope.kind === 'pattern' ? rule.scope.value : rule.scope.value.replace(/^https?:\/\//, '');
}

/** Row status: a disabled rule is off whatever the page says; otherwise what the page reported. */
export function rowStatusText(rule: Rule, statuses: RuleStatus[]): string {
    if (!rule.enabled) {
        return 'disabled';
    }
    const status = statuses.find((s) => s.id === rule.id);
    if (!status) {
        return 'not evaluated on this page';
    }
    return status.status === 'applied' ? 'applied' : reasonText(status.status);
}
