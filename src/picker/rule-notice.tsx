// Popup section for saved rules: the degraded notice (ADR 0011) and a list to disable, enable
// and remove them.

import {m} from 'malevic';
import {getContext} from 'malevic/dom';

import type {TabInfo} from '../definitions';
import type {Rule} from '../rules/schema';
import {deleteRule, getRules, setRuleEnabled} from '../rules/storage';

import type {RuleStatus} from './degradation';
import {RULE_STATUS_MESSAGE} from './message';
import {degradedRules, noticeHeading, reasonText, rowStatusText, rulesToShow, sanitizeStatuses, scopeText, MAX_SELECTOR_SHOWN} from './rule-list';

/** Ask the tab's top frame for its rule statuses; empty when the page has no content script. */
export async function fetchRuleStatuses(tabId: number): Promise<RuleStatus[]> {
    try {
        return sanitizeStatuses(await chrome.tabs.sendMessage(tabId, {type: RULE_STATUS_MESSAGE}, {frameId: 0}));
    } catch {
        return [];
    }
}

interface NoticeStore {
    tabId?: number | null;
    statuses?: RuleStatus[];
    rules?: Rule[];
    allSites?: boolean;
    error?: string;
}

export function RuleNotice(props: {tab: TabInfo}) {
    const context = getContext();
    const store: NoticeStore = context.store;
    const tabId = props.tab.id;

    const loadRules = async () => {
        try {
            store.rules = (await getRules()).rules;
        } catch {
            store.error = 'Could not read saved rules.';
        }
        context.refresh();
    };
    const act = async (change: () => Promise<unknown>) => {
        store.error = undefined;
        try {
            if ((await change()) === false) {
                store.error = 'That rule is no longer stored.';
            }
        } catch {
            store.error = 'Could not change the rule.';
        }
        await loadRules();
    };

    if (tabId != null && store.tabId !== tabId) {
        store.tabId = tabId;
        fetchRuleStatuses(tabId).then((statuses) => {
            store.statuses = statuses;
            context.refresh();
        });
        loadRules();
    }

    const rules = store.rules ?? [];
    // Statuses for rules that were removed or disabled here are stale until the page re-reads.
    const live = new Set(rules.filter((r) => r.enabled).map((r) => r.id));
    const statuses = (store.statuses ?? []).filter((s) => live.has(s.id));
    const degraded = degradedRules(statuses);
    const shown = rulesToShow(rules, props.tab.url, store.allSites === true);
    const anyRules = rules.length > 0;

    if (degraded.length === 0 && !anyRules && !store.error) {
        return null;
    }
    return (
        <section class="m-section duskwright-rule-notice" role="status">
            {degraded.length > 0 ? (
                <div class="duskwright-rule-notice__degraded">
                    <strong>{noticeHeading(degraded.length)}</strong>
                    <ul class="duskwright-rule-notice__list">
                        {degraded.map((s) => (
                            <li><code>{s.selector}</code> {reasonText(s.status)}</li>
                        ))}
                    </ul>
                </div>
            ) : null}
            {anyRules ? (
                <div class="duskwright-saved-rules">
                    <strong>{store.allSites ? 'Saved rules, all sites' : 'Saved rules, this page'}</strong>
                    <ul class="duskwright-rule-notice__list">
                        {shown.map((rule) => (
                            <li class="duskwright-saved-rules__row" data-rule-id={rule.id}>
                                <code>{rule.selector.slice(0, MAX_SELECTOR_SHOWN)}</code>
                                <div class="duskwright-saved-rules__meta">{scopeText(rule)}, {rowStatusText(rule, statuses)}</div>
                                <button
                                    type="button"
                                    class="duskwright-saved-rules__toggle"
                                    onclick={() => act(() => setRuleEnabled(rule.id, !rule.enabled))}
                                >
                                    {rule.enabled ? 'Disable' : 'Enable'}
                                </button>
                                <button
                                    type="button"
                                    class="duskwright-saved-rules__remove"
                                    onclick={() => act(async () => {
                                        await deleteRule(rule.id);
                                    })}
                                >
                                    Remove
                                </button>
                            </li>
                        ))}
                    </ul>
                    {shown.length === 0 ? <div>No saved rules for this page.</div> : null}
                    <button
                        type="button"
                        class="duskwright-saved-rules__scope"
                        onclick={() => {
                            store.allSites = !store.allSites;
                            context.refresh();
                        }}
                    >
                        {store.allSites ? 'Show this page only' : `Show all sites (${rules.length})`}
                    </button>
                </div>
            ) : null}
            {store.error ? <div class="duskwright-rule-notice__error" role="alert">{store.error}</div> : null}
        </section>
    );
}
