import {test, expect} from '@playwright/test';
import type {BrowserContext, Page} from '@playwright/test';

import {launchContext} from './harness';
import {startFixtureServers} from '../fixtures/server.mjs';

// The project's motivating failure, as an explicit test (issue #24).
//
// Google Sheets reads its cells' inline style back out of the DOM into its document model, so
// anything an extension writes into a cell lands in the user's spreadsheet. `sheets-model.html`
// reproduces that: a JS model, cells rendered with inline styles, and a read-back path plus a
// MutationObserver feeding the DOM back into the model.
//
// Asserting on the rendered DOM alone would not be enough — the model is what gets saved. These
// assertions are on `window.__sheetsModelJSON()` (the model after a fresh DOM read-back) and on
// each cell's raw `style` attribute, at three points: without the extension, with it enabled and
// theming, and after it has been disabled again.

const SETTLE_MS = 2200;
const THEME_TIMEOUT_MS = 30000;
const TEARDOWN_TIMEOUT_MS = 15000;
const CELL = '[data-cell-id="R1C1"]';

let servers: Awaited<ReturnType<typeof startFixtureServers>>;

test.beforeAll(async () => {
    servers = await startFixtureServers();
});

test.afterAll(async () => {
    await servers?.close();
});

interface PageState {
    modelJSON: string;
    styleAttrs: Array<string | null>;
    color: string;
    backgroundColor: string;
}

async function readState(page: Page): Promise<PageState> {
    return await page.evaluate((cellSelector) => {
        const cell = document.querySelector(cellSelector as string)!;
        const cs = getComputedStyle(cell);
        return {
            modelJSON: (window as unknown as {__sheetsModelJSON: () => string}).__sheetsModelJSON(),
            styleAttrs: Array.from(document.querySelectorAll('#grid .cell')).map((el) => el.getAttribute('style')),
            color: cs.color,
            backgroundColor: cs.backgroundColor,
        };
    }, CELL) as PageState;
}

/**
 * Switch the extension off the way the popup does: the popup page sends a settings change to the
 * background. The background only accepts that message from its own UI pages, so it is sent from
 * one rather than faked from the test.
 */
async function disableExtension(context: BrowserContext): Promise<void> {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const url = new URL(worker.url());
    const origin = `${url.protocol}//${url.host}`;
    const popup = await context.newPage();
    try {
        await popup.goto(`${origin}/ui/popup/index.html`, {waitUntil: 'load'});
        await popup.evaluate(() => chrome.runtime.sendMessage({
            type: 'ui-bg-change-settings',
            data: {enabled: false},
        }));
    } finally {
        await popup.close();
    }
}

test('enable, theme, disable: the document model and cell styles are byte-identical throughout', async () => {
    const url = `${servers.pagesOrigin}/sheets-model.html`;

    // Control: a clean browser, no extension.
    const clean = await launchContext(false);
    let control: PageState;
    try {
        const page = await clean.newPage();
        await page.goto(url, {waitUntil: 'load'});
        await page.waitForTimeout(SETTLE_MS);
        control = await readState(page);
    } finally {
        await clean.close();
    }
    expect(control.styleAttrs.length, 'the fixture rendered no cells').toBeGreaterThan(0);
    expect(control.styleAttrs.every((s) => s !== null && s.includes('color')), 'control cells lack inline style').toBe(true);

    const context = await launchContext(true);
    try {
        const page = await context.newPage();
        await page.goto(url, {waitUntil: 'load'});
        await page.waitForTimeout(SETTLE_MS);

        // Enabled. Theming must have happened, or "nothing changed" is trivially true. Poll for it:
        // how long the engine takes depends on machine load, and a fixed wait would be flaky.
        await expect.poll(
            async () => (await readState(page)).backgroundColor,
            {timeout: THEME_TIMEOUT_MS, message: `the extension themed nothing (clean background ${control.backgroundColor})`},
        ).not.toBe(control.backgroundColor);
        await page.waitForTimeout(500);
        const enabled = await readState(page);
        expect(
            enabled.backgroundColor,
            `the extension themed nothing (clean background ${control.backgroundColor})`,
        ).not.toBe(control.backgroundColor);
        expect(enabled.color, 'the cell text colour was not themed').not.toBe(control.color);

        // The model and the attributes while theming is live.
        expect(enabled.modelJSON, 'document model changed while the extension was enabled').toBe(control.modelJSON);
        expect(enabled.styleAttrs, 'cell style attributes changed while enabled').toEqual(control.styleAttrs);

        // Disable, and wait for the theme to actually come off the page.
        await disableExtension(context);
        await expect.poll(
            async () => (await readState(page)).backgroundColor,
            {timeout: TEARDOWN_TIMEOUT_MS, message: 'theming was not torn down after disabling'},
        ).toBe(control.backgroundColor);
        await page.waitForTimeout(500);

        const disabled = await readState(page);
        expect(disabled.color).toBe(control.color);
        expect(disabled.modelJSON, 'document model changed after the extension was disabled').toBe(control.modelJSON);
        expect(disabled.styleAttrs, 'cell style attributes changed after disable').toEqual(control.styleAttrs);
    } finally {
        await context.close();
    }
});
