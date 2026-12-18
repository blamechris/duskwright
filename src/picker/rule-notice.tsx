// Popup notice for saved rules that degraded on the active tab (ADR 0011).

import {m} from 'malevic';
import {getContext} from 'malevic/dom';

import type {TabInfo} from '../definitions';

import type {RuleStatus} from './degradation';
import {RULE_STATUS_MESSAGE} from './message';

const REASONS: Record<string, string> = {
    'no-match': 'matches nothing on this page',
    'over-match': 'matches more elements than when it was saved',
    'invalid': 'is not a usable selector',
};

export function degradedRules(statuses: RuleStatus[]): RuleStatus[] {
    return statuses.filter((s) => s.status !== 'applied');
}

export function noticeHeading(count: number): string {
    return `${count} saved rule${count === 1 ? '' : 's'} no longer match${count === 1 ? 'es' : ''} this page`;
}

export function reasonText(status: RuleStatus['status']): string {
    return REASONS[status] ?? status;
}

/** Ask the tab's top frame for its rule statuses; empty when the page has no content script. */
export async function fetchRuleStatuses(tabId: number): Promise<RuleStatus[]> {
    try {
        const reply = await chrome.tabs.sendMessage(tabId, {type: RULE_STATUS_MESSAGE}, {frameId: 0});
        return Array.isArray(reply) ? reply : [];
    } catch {
        return [];
    }
}

interface NoticeStore {
    tabId?: number | null;
    statuses?: RuleStatus[];
}

export function RuleNotice(props: {tab: TabInfo}) {
    const context = getContext();
    const store: NoticeStore = context.store;
    const tabId = props.tab.id;
    if (tabId != null && store.tabId !== tabId) {
        store.tabId = tabId;
        fetchRuleStatuses(tabId).then((statuses) => {
            store.statuses = statuses;
            context.refresh();
        });
    }
    const degraded = degradedRules(store.statuses ?? []);
    if (degraded.length === 0) {
        return null;
    }
    return (
        <section class="m-section duskwright-rule-notice" role="status" style="padding: 8px 12px; font-size: 12px;">
            <strong>{noticeHeading(degraded.length)}</strong>
            <ul style="margin: 4px 0 0; padding-left: 16px;">
                {degraded.map((s) => (
                    <li><code>{s.selector}</code> {reasonText(s.status)}</li>
                ))}
            </ul>
        </section>
    );
}
