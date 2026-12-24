import {test, expect} from '@playwright/test';
import type {BrowserContext, Page, Worker} from '@playwright/test';

import {launchContext} from '../purity/harness';
import {startFixtureServers} from '../fixtures/server.mjs';

// Issue #131: a saved rule can be listed in the popup, disabled, enabled and removed, and the
// page follows without a reload (the content script watches the rule keys).

const FIXTURE = 'selectors-stable-ids.html';
const SELECTOR = '#site-header';

let servers: Awaited<ReturnType<typeof startFixtureServers>>;
let context: BrowserContext;
let page: Page;
let worker: Worker;
let url: string;

test.beforeAll(async () => {
    servers = await startFixtureServers();
});

test.afterAll(async () => {
    await servers?.close();
});

test.beforeEach(async () => {
    context = await launchContext(true);
    worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    url = `${servers.pagesOrigin}/${FIXTURE}`;
    page = await context.newPage();
    await page.goto(url, {waitUntil: 'load'});
});

test.afterEach(async () => {
    await context?.close();
});

async function saveRule(selector: string, scopeValue: string): Promise<string> {
    return worker.evaluate(async ({selector: sel, scopeValue: scope}) => {
        const id = crypto.randomUUID();
        const rule = {
            version: 1,
            id,
            scope: {kind: 'prefix', value: scope},
            selector: sel,
            selectorMeta: {confidence: 0.9, strategy: 'id', expectedMatches: 1},
            treatment: 'invert',
            enabled: true,
            createdAt: Date.now(),
            source: 'user',
        };
        await chrome.storage.local.set({[`duskwright.rule.${id}`]: rule});
        return id;
    }, {selector, scopeValue});
}

async function storedRules(): Promise<Array<Record<string, any>>> {
    return worker.evaluate(async () => {
        const all = await chrome.storage.local.get(null);
        return Object.entries(all).filter(([k]) => k.startsWith('duskwright.rule.')).map(([, v]) => v as Record<string, any>);
    });
}

/**
 * The popup lists rules for the active tab, so make the fixture tab the active one first. The
 * popup sometimes never renders under load, so a window that does not is closed and reopened.
 */
async function openPopup(): Promise<Page> {
    for (let attempt = 0; attempt < 3; attempt++) {
        await page.bringToFront();
        const popupPromise = context.waitForEvent('page');
        await worker.evaluate(async () => {
            await chrome.windows.create({url: chrome.runtime.getURL('ui/popup/index.html'), type: 'popup', width: 400, height: 600});
        });
        const popup = await popupPromise;
        const rendered = await expect.poll(async () => {
            await popup.reload({waitUntil: 'load'}).catch(() => {});
            return popup.locator('.header').first().waitFor({timeout: 4000}).then(() => true, () => false);
        }, {timeout: 20000}).toBe(true).then(() => true, () => false);
        if (rendered) {
            return popup;
        }
        await popup.close();
    }
    throw new Error('popup never rendered');
}

const inverted = () => page.evaluate(
    (sel) => getComputedStyle(document.querySelector(sel)!).filter.includes('invert'), SELECTOR);

test('the popup lists a saved rule, and removing it drops it from storage and the page', async () => {
    await saveRule(SELECTOR, url);
    await expect.poll(inverted).toBe(true);

    const popup = await openPopup();
    const row = popup.locator('.duskwright-saved-rules__row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(SELECTOR);
    await expect(row).toContainText('applied');

    await row.locator('.duskwright-saved-rules__remove').click();
    await expect(popup.locator('.duskwright-saved-rules__row')).toHaveCount(0);
    expect(await storedRules()).toEqual([]);
    await expect.poll(inverted).toBe(false);
});

test('disabling a rule turns it off without deleting it, and enabling brings it back', async () => {
    await saveRule(SELECTOR, url);
    await expect.poll(inverted).toBe(true);

    const popup = await openPopup();
    const row = popup.locator('.duskwright-saved-rules__row');
    await row.locator('.duskwright-saved-rules__toggle').click();
    await expect(row).toContainText('disabled');
    await expect(row.locator('.duskwright-saved-rules__toggle')).toHaveText('Enable');
    expect((await storedRules())[0].enabled).toBe(false);
    await expect.poll(inverted).toBe(false);

    await row.locator('.duskwright-saved-rules__toggle').click();
    await expect(row.locator('.duskwright-saved-rules__toggle')).toHaveText('Disable');
    expect((await storedRules())[0].enabled).toBe(true);
    await expect.poll(inverted).toBe(true);
});

test('rules for other sites are listed only under "all sites"', async () => {
    await saveRule('#other', 'https://elsewhere.example/');
    await saveRule(SELECTOR, url);

    const popup = await openPopup();
    await expect(popup.locator('.duskwright-saved-rules__row')).toHaveCount(1);
    await popup.locator('.duskwright-saved-rules__scope').click();
    await expect(popup.locator('.duskwright-saved-rules__row')).toHaveCount(2);
});
