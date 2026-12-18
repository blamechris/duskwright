// Background side of the picker entry point: the `toggle-picker` command asks the active
// tab's top frame to toggle the overlay. Iframes are not covered yet (#35).

import {PICKER_TOGGLE_MESSAGE} from './message';

export function registerPickerCommand(): void {
    chrome.commands.onCommand.addListener(async (command) => {
        if (command !== 'toggle-picker') {
            return;
        }
        const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
        if (tab?.id !== undefined) {
            chrome.tabs.sendMessage(tab.id, {type: PICKER_TOGGLE_MESSAGE}, {frameId: 0}).catch(() => {});
        }
    });
}
