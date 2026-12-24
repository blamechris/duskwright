import {test, expect} from '@playwright/test';
import type {BrowserContext, Page, Worker} from '@playwright/test';

import {launchContext} from '../purity/harness';
import {startFixtureServers} from '../fixtures/server.mjs';

// Issue #34: a stored selector that stops matching exactly what it matched when saved is not
// applied, and the popup says so. The same URL is served three times with a different body
// (context.route), so the only thing that changes between runs is the page DOM.

const FIXTURE = 'selectors-stable-ids.html';
const SELECTOR = '#site-header';
const STATUS_MESSAGE = 'duskwright-rule-status';

const WITHOUT_TARGET = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>changed</title></head><body><section id="renamed-header">Renamed</section><section>Other</section></body></html>';
const WITH_TWO_TARGETS = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>changed</title></head><body><section id="site-header">One</section><section id="site-header">Two</section></body></html>';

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
    await worker.evaluate(async ({prefix, selector}) => {
        const rule = {
            version: 1,
            id: crypto.randomUUID(),
            scope: {kind: 'prefix', value: prefix},
            selector,
            selectorMeta: {confidence: 0.9, strategy: 'id', expectedMatches: 1},
            treatment: 'invert',
            enabled: true,
            createdAt: Date.now(),
            source: 'user',
        };
        await chrome.storage.local.set({[`duskwright.rule.${rule.id}`]: rule});
    }, {prefix: url, selector: SELECTOR});
    page = await context.newPage();
});

test.afterEach(async () => {
    await context?.close();
});

async function serveBody(body: string | null): Promise<void> {
    await context.unroute(url);
    if (body !== null) {
        await context.route(url, (route) => route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body}));
    }
}

async function ruleStatuses(): Promise<Array<{selector: string; status: string; count: number}>> {
    return worker.evaluate(async ({message, fixtureUrl}) => {
        const [tab] = await chrome.tabs.query({url: fixtureUrl});
        return chrome.tabs.sendMessage(tab.id!, {type: message}, {frameId: 0});
    }, {message: STATUS_MESSAGE, fixtureUrl: url});
}

/**
 * A popup-type window is not a "normal" window, so the extension's active-tab lookup falls
 * through to the active tab of the normal window: the fixture tab. The popup renders a loader
 * until the background's startup barrier opens, so reload until it has rendered its sections.
 */
async function openPopup(): Promise<Page> {
    const popupPromise = context.waitForEvent('page');
    await worker.evaluate(async () => {
        await chrome.windows.create({url: chrome.runtime.getURL('ui/popup/index.html'), type: 'popup', width: 400, height: 600});
    });
    const popup = await popupPromise;
    await expect.poll(async () => {
        await popup.reload({waitUntil: 'load'});
        return popup.locator('.header').first().waitFor({timeout: 4000}).then(() => true, () => false);
    }, {timeout: 40000, message: 'popup never rendered'}).toBe(true);
    return popup;
}

const filters = () => page.evaluate(() => Array.from(document.querySelectorAll('*')).map((e) => getComputedStyle(e).filter).filter((f) => f !== 'none'));

test('the rule applies on the original page', async () => {
    await page.goto(url, {waitUntil: 'load'});
    await expect.poll(async () => (await filters()).some((f) => f.includes('invert'))).toBe(true);
    expect(await ruleStatuses()).toEqual([expect.objectContaining({selector: SELECTOR, status: 'applied', count: 1})]);
});

test('a page without the element: nothing is inverted, status is no-match', async () => {
    await serveBody(WITHOUT_TARGET);
    await page.goto(url, {waitUntil: 'load'});
    await expect.poll(async () => (await ruleStatuses())[0]?.status).toBe('no-match');
    expect(await filters()).toEqual([]);
});

test('a page with two matches: neither is inverted, status is over-match', async () => {
    await serveBody(WITH_TWO_TARGETS);
    await page.goto(url, {waitUntil: 'load'});
    await expect.poll(async () => (await ruleStatuses())[0]?.status).toBe('over-match');
    expect(await filters()).toEqual([]);
    expect((await ruleStatuses())[0].count).toBe(2);
});

test('the popup names the selector and reason for the active tab', async () => {
    await serveBody(WITHOUT_TARGET);
    await page.goto(url, {waitUntil: 'load'});
    await expect.poll(async () => (await ruleStatuses())[0]?.status).toBe('no-match');

    const popup = await openPopup();
    const notice = popup.locator('.duskwright-rule-notice');
    await expect(notice).toContainText('1 saved rule no longer matches this page');
    await expect(notice).toContainText(SELECTOR);
    await expect(notice).toContainText('matches nothing on this page');
});

test('the popup shows no notice when every rule applies', async () => {
    await page.goto(url, {waitUntil: 'load'});
    await expect.poll(async () => (await ruleStatuses())[0]?.status).toBe('applied');
    const popup = await openPopup();
    await popup.waitForTimeout(1500);
    // The saved-rules list is still shown; only the degraded warning must be absent.
    await expect(popup.locator('.duskwright-rule-notice__degraded')).toHaveCount(0);
});
