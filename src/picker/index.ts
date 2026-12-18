// Content-side entry for the picker. Never activates by itself: it only reacts to the
// toggle message the background sends for the `toggle-picker` command.

import {saveRule} from '../rules/storage';

import {applyUserRules, getRuleStatuses} from './apply';
import {startPicker} from './overlay';
import type {PickerSession} from './overlay';
import {PICKER_TOGGLE_MESSAGE, RULE_STATUS_MESSAGE} from './message';
import {buildPickedRule} from './rule';

let session: PickerSession | null = null;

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
            const rule = buildPickedRule(generated, location.href, crypto.randomUUID(), Date.now());
            if (rule) {
                saveRule(rule).then(applyUserRules).catch(() => {});
            }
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
