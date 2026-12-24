import {expect} from '@playwright/test';
import type {BrowserContext, Page, Worker} from '@playwright/test';

const ATTEMPTS = 3;
const RENDER_BUDGET_MS = 20_000;
const WINDOW_OPEN_MS = 10_000;
const RENDER_WAIT_MS = 4_000;

/**
 * Open the extension popup as a popup-type window over `tab` and wait until it has rendered.
 *
 * A popup-type window is not a "normal" window, so the extension's active-tab lookup falls
 * through to the active tab of the normal window; `tab` is brought to the front first so that
 * is the fixture tab. The popup renders a loader until the background's startup barrier opens,
 * so it is reloaded until its header appears. Under load a popup window sometimes never
 * renders at all; such a window is closed and a fresh one opened, up to three times.
 *
 * Each window gets 10 s to open and 20 s to render; a reload and a render wait in flight at the
 * deadline can add up to 8 s. Worst case is about 3 x 38 s = 114 s, so callers need a test
 * timeout well above the 60 s default (see `POPUP_SPEC_TIMEOUT_MS`).
 */
const isPopup = (page: Page) => page.url().includes('/ui/popup/');

async function closePopups(context: BrowserContext): Promise<void> {
    await Promise.all(context.pages().filter(isPopup).map((page) => page.close().catch(() => {})));
}

export async function openPopup(context: BrowserContext, worker: Worker, tab: Page): Promise<Page> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        await tab.bringToFront();
        const popupPromise = context.waitForEvent('page', {timeout: WINDOW_OPEN_MS}).catch(() => null);
        await worker.evaluate(async () => {
            await chrome.windows.create({url: chrome.runtime.getURL('ui/popup/index.html'), type: 'popup', width: 400, height: 600});
        });
        const popup = await popupPromise;
        if (popup === null) {
            // A window that opens late must not be taken for the next attempt's.
            await closePopups(context);
            continue;
        }
        const rendered = await expect.poll(async () => {
            // Bounded, so one hung reload cannot outlast the window's budget.
            await popup.reload({waitUntil: 'load', timeout: RENDER_WAIT_MS}).catch(() => {});
            return popup.locator('.header').first().waitFor({timeout: RENDER_WAIT_MS}).then(() => true, () => false);
        }, {timeout: RENDER_BUDGET_MS}).toBe(true).then(() => true, () => false);
        if (rendered) {
            return popup;
        }
        await popup.close().catch(() => {});
    }
    throw new Error(`popup never rendered after ${ATTEMPTS} windows`);
}

/** Test timeout for a spec that opens the popup: its worst case, plus room for the test's own steps. */
export const POPUP_SPEC_TIMEOUT_MS = 180_000;
