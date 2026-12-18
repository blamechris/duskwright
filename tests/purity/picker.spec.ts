import {test, expect} from '@playwright/test';
import type {BrowserContext, Page, Worker} from '@playwright/test';

import {launchContext, RECORDER} from './harness';
import {isViolation, describeViolation} from './ownership';
import type {MutationDesc} from './ownership';
import {startFixtureServers} from '../fixtures/server.mjs';

// ADR 0002 C4 applies to the picker too: the overlay may add and remove its own host on <html>
// and touch nothing else, including transiently.

const FIXTURE = 'selectors-stable-ids.html';
const TARGET = '#site-header';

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
    await page.addInitScript(RECORDER);
    await page.goto(`${servers.pagesOrigin}/${FIXTURE}`, {waitUntil: 'load'});
    // Let theming settle, then watch only what the picker does.
    await page.waitForTimeout(2200);
    await page.evaluate('window.__purityLog.length = 0');
});

test.afterEach(async () => {
    await context?.close();
});

async function toggle(): Promise<void> {
    await worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({url: '*://*/*selectors-stable-ids.html'});
        await chrome.tabs.sendMessage(tab.id!, {type: 'duskwright-picker-toggle'}, {frameId: 0});
    });
}

async function log(): Promise<MutationDesc[]> {
    return page.evaluate('window.__purityLog') as Promise<MutationDesc[]>;
}

function expectClean(mutations: MutationDesc[]): void {
    expect(mutations.filter(isViolation).map(describeViolation)).toEqual([]);
}

test('opening, hovering and cancelling touches no page node', async () => {
    await toggle();
    await expect(page.locator('#duskwright-host')).toHaveCount(1);
    const box = (await page.locator(TARGET).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.keyboard.press('Escape');
    await expect(page.locator('#duskwright-host')).toHaveCount(0);

    const mutations = await log();
    // The recorder saw the exempt host come and go, so an empty violation list is not vacuous.
    expect(mutations.some((m) => m.added.some((n) => n.id === 'duskwright-host'))).toBe(true);
    expect(mutations.some((m) => m.removed.some((n) => n.id === 'duskwright-host'))).toBe(true);
    expectClean(mutations);
});

test('committing a rule and applying it touches no page node', async () => {
    await toggle();
    const box = (await page.locator(TARGET).boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect.poll(() => page.evaluate(
        (sel) => getComputedStyle(document.querySelector(sel)!).filter, TARGET)).toContain('invert');

    expectClean(await log());
});
