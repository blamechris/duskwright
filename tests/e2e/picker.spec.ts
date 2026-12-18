import {test, expect} from '@playwright/test';
import type {BrowserContext, Page, Worker} from '@playwright/test';

import {launchContext} from '../purity/harness';
import {startFixtureServers} from '../fixtures/server.mjs';

// The E4 acceptance: load the extension, pick an element on a fixture page, reload, and the
// saved rule still applies. The toggle is sent from the service worker the way the
// `toggle-picker` command handler sends it (the keyboard shortcut itself is not drivable).

const FIXTURE = 'selectors-stable-ids.html';
const TARGET = '#site-header';
const SIBLING = "[data-testid='results-panel']";
const HOST = '#duskwright-host';

let servers: Awaited<ReturnType<typeof startFixtureServers>>;
let context: BrowserContext;
let page: Page;
let worker: Worker;

test.beforeAll(async () => {
    servers = await startFixtureServers();
});

test.afterAll(async () => {
    await servers?.close();
});

test.beforeEach(async () => {
    context = await launchContext(true);
    worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    page = await context.newPage();
    await page.goto(`${servers.pagesOrigin}/${FIXTURE}`, {waitUntil: 'load'});
});

test.afterEach(async () => {
    await context?.close();
});

async function togglePicker(): Promise<void> {
    await worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({url: '*://*/*selectors-stable-ids.html'});
        await chrome.tabs.sendMessage(tab.id!, {type: 'duskwright-picker-toggle'}, {frameId: 0});
    });
}

async function storedRules(): Promise<Array<Record<string, any>>> {
    return worker.evaluate(async () => {
        const all = await chrome.storage.local.get(null);
        return Object.entries(all).filter(([k]) => k.startsWith('duskwright.rule.')).map(([, v]) => v as Record<string, any>);
    });
}

async function hoverTarget(): Promise<{x: number; y: number}> {
    const box = (await page.locator(TARGET).boundingBox())!;
    const point = {x: box.x + box.width / 2, y: box.y + box.height / 2};
    await page.mouse.move(point.x, point.y);
    return point;
}

const filterOf = (selector: string) => page.evaluate(
    (sel) => getComputedStyle(document.querySelector(sel)!).filter, selector);

test('pick an element, reload, and the saved rule still applies', async () => {
    await togglePicker();
    await expect(page.locator(HOST)).toHaveCount(1);
    const point = await hoverTarget();
    await page.mouse.click(point.x, point.y);

    await expect(page.locator(HOST)).toHaveCount(0);
    const rules = await storedRules();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({selector: TARGET, treatment: 'invert', enabled: true, source: 'user', version: 1});

    // Applied immediately, before any reload.
    await expect.poll(() => filterOf(TARGET)).toContain('invert');

    await page.reload({waitUntil: 'load'});
    await expect.poll(() => filterOf(TARGET)).toContain('invert');
    expect(await filterOf(SIBLING)).toBe('none');
});

test('Esc cancels: no rule stored, overlay removed', async () => {
    await togglePicker();
    await expect(page.locator(HOST)).toHaveCount(1);
    await hoverTarget();
    await page.keyboard.press('Escape');

    await expect(page.locator(HOST)).toHaveCount(0);
    expect(await storedRules()).toHaveLength(0);
    expect(await filterOf(TARGET)).toBe('none');
});

test('a stored selector that smuggles declarations is not applied; a plain one still is', async () => {
    const prefix = `${servers.pagesOrigin}/${FIXTURE}`;
    await worker.evaluate(async ({prefix, smuggled, plain}) => {
        const rule = (selector: string) => ({
            version: 1,
            id: crypto.randomUUID(),
            scope: {kind: 'prefix', value: prefix},
            selector,
            selectorMeta: {confidence: 0.9, strategy: 'id', expectedMatches: 1},
            treatment: 'invert',
            enabled: true,
            createdAt: Date.now(),
            source: 'imported',
        });
        const a = rule(smuggled);
        const b = rule(plain);
        await chrome.storage.local.set({[`duskwright.rule.${a.id}`]: a, [`duskwright.rule.${b.id}`]: b});
    }, {prefix, smuggled: `${TARGET} { outline: 7px solid red; b`, plain: SIBLING});

    await page.reload({waitUntil: 'load'});
    await expect.poll(() => filterOf(SIBLING)).toContain('invert');
    expect(await filterOf(TARGET)).toBe('none');
    expect(await page.evaluate((sel) => getComputedStyle(document.querySelector(sel)!).outlineStyle, TARGET)).toBe('none');
});
