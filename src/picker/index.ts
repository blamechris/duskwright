// Content-side entry for the picker. Never activates by itself: it only reacts to the
// toggle message the background sends for the `toggle-picker` command.

import type {Rule} from '../rules/schema';
import {saveRule} from '../rules/storage';

import {getRuleStatuses} from './apply';
import {showPickerNotice, startPicker} from './overlay';
import type {PickerSession} from './overlay';
import type {GeneratedSelector} from './selector';
import {PICKER_TOGGLE_MESSAGE, RULE_STATUS_MESSAGE} from './message';
import {buildPickedRule} from './rule';
import {generateRuleId} from './rule-id';

let session: PickerSession | null = null;

export const SAVE_FAILED_MESSAGE = 'Duskwright could not save this rule.';
export const BUILD_FAILED_MESSAGE = 'Duskwright cannot save a rule for this element or page.';

export function commitPickedRule(generated: GeneratedSelector): void {
    let rule: Rule | null = null;
    try {
        rule = buildPickedRule(generated, location.href, generateRuleId(), Date.now());
    } catch {
        rule = null;
    }
    if (!rule) {
        showPickerNotice(BUILD_FAILED_MESSAGE);
        return;
    }
    saveRule(rule).catch(() => showPickerNotice(SAVE_FAILED_MESSAGE));
}

export function togglePicker(): void {
    if (session) {
        session.stop();
        session = null;
        return;
    }
    session = startPicker({
        onExit() {
            session = null;
        },
        onCommit(generated) {
            commitPickedRule(generated);
        },
    });
}

export function listenForPickerToggle(): void {
    chrome.runtime.onMessage.addListener((message: {type?: string}, _sender, sendResponse) => {
        if (message?.type === PICKER_TOGGLE_MESSAGE) {
            togglePicker();
        } else if (message?.type === RULE_STATUS_MESSAGE) {
            sendResponse(getRuleStatuses());
        }
    });
}
