import {test, expect} from '@playwright/test';
import type {BrowserContext, Page, Worker} from '@playwright/test';

import {launchContext} from '../purity/harness';
import {startFixtureServers} from '../fixtures/server.mjs';

const SELECTOR = '.card';
const ENGINES = ['dynamicTheme', 'staticTheme', 'cssFilter', 'svgFilter'];

let servers: Awaited<ReturnType<typeof startFixtureServers>>;
let context: BrowserContext;
let worker: Worker;
let ui: Page;
let page: Page;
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
    ui = await context.newPage();
    const origin = `chrome-extension://${new URL(worker.url()).host}`;
    // Like the mode purity tests, wait for the background's startup barrier through its UI API.
    await expect.poll(async () => {
        await ui.goto(`${origin}/ui/popup/index.html`, {waitUntil: 'load'});
        return ask({type: 'ui-bg-get-data'});
    }, {timeout: 40000, message: 'background never became ready'}).toMatchObject({data: {settings: expect.any(Object)}});
    await settings({detectDarkTheme: false});
    url = `${servers.pagesOrigin}/already-dark.html`;
    // Declare the fixture's native dark scheme explicitly. Its short body leaves viewport
    // space outside the dark background, so luminance sampling alone is not deterministic.
    await context.route(url, async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace('<head>', '<head><meta name="color-scheme" content="dark">');
        await route.fulfill({response, body});
    });
    await worker.evaluate(async ({prefix, selector}) => {
        const rule = {
            version: 1,
            id: crypto.randomUUID(),
            scope: {kind: 'prefix', value: prefix},
            selector,
            selectorMeta: {confidence: 0.9, strategy: 'class', expectedMatches: 1},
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

type Reply = {data?: {settings?: Record<string, unknown>}; error?: string} | undefined;

async function ask(message: object): Promise<Reply> {
    return ui.evaluate((m) => chrome.runtime.sendMessage(m).catch((error) => ({error: String(error)})), message)
        .catch((error) => ({error: String(error)}));
}

async function settings(data: Record<string, unknown>): Promise<void> {
    await ask({type: 'ui-bg-change-settings', data});
    await expect.poll(async () => (await ask({type: 'ui-bg-get-data'}))?.data?.settings).toMatchObject(data);
}

async function statuses(): Promise<Array<{selector: string; status: string; count: number}>> {
    return worker.evaluate((id) => chrome.tabs.sendMessage(id, {type: 'duskwright-rule-status'}, {frameId: 0}), await fixtureTabId());
}

async function storedRules(): Promise<object> {
    return worker.evaluate(async () => Object.fromEntries(
        Object.entries(await chrome.storage.local.get(null)).filter(([key]) => key.startsWith('duskwright.rule.')),
    ));
}

async function filter(): Promise<string> {
    return page.locator(SELECTOR).evaluate((element) => getComputedStyle(element).filter);
}

async function ruleCss(): Promise<string[]> {
    return page.evaluate(() => Array.from(document.adoptedStyleSheets).flatMap(
        (sheet) => Array.from(sheet.cssRules).map((rule) => rule.cssText),
    ).filter((text) => text.includes('.card') && text.includes('invert(1)')));
}

async function fixtureTabId(): Promise<number> {
    const [tab] = await worker.evaluate((fixtureUrl) => chrome.tabs.query({url: fixtureUrl}), page.url());
    return tab.id!;
}

for (const engine of ENGINES) {
    test(`${engine}: detector withdrawal clears user rules and re-enable restores them without saving`, async () => {
        await ask({type: 'ui-bg-set-theme', data: {engine}});
        await expect.poll(async () => (await ask({type: 'ui-bg-get-data'}))?.data?.settings).toMatchObject({theme: {engine}});
        await page.goto(url, {waitUntil: 'load'});
        await expect.poll(filter).toContain('invert');
        await expect.poll(statuses).toEqual([expect.objectContaining({selector: SELECTOR, status: 'applied', count: 1})]);
        expect(await ruleCss()).not.toEqual([]);
        const saved = await storedRules();

        // The background normally follows detection with CLEAN_UP, which would hide a missing
        // teardown in the content-script callback. Hold only that downstream message: the real
        // detector, engine callbacks and asynchronous storage reads still run in the extension.
        await worker.evaluate(() => {
            const state = {held: 0, hold: true};
            (globalThis as any).__ruleThemeTest = state;
            const send = chrome.tabs.sendMessage.bind(chrome.tabs);
            chrome.tabs.sendMessage = ((tabId: number, message: {type: string}, ...options: unknown[]) => {
                if (state.hold && message.type === 'bg-cs-clean-up') {
                    state.held++;
                    return Promise.resolve();
                }
                return (send as any)(tabId, message, ...options);
            }) as typeof chrome.tabs.sendMessage;
        });
        // A same-value write emits no change event. Spy directly in the content script's world.
        const tabId = await fixtureTabId();
        await worker.evaluate((id) => chrome.scripting.executeScript({
            target: {tabId: id},
            func: () => {
                (globalThis as any).__ruleWrites = 0;
                const local = chrome.storage.local;
                const set = local.set.bind(local);
                local.set = ((items: Record<string, unknown>, ...args: unknown[]) => {
                    if (Object.keys(items).some((key) => key.startsWith('duskwright.rule.'))) {
                        (globalThis as any).__ruleWrites++;
                    }
                    return (set as any)(items, ...args);
                }) as typeof local.set;
            },
        }), tabId);

        await settings({detectDarkTheme: true});
        await expect.poll(() => worker.evaluate(() => (globalThis as any).__ruleThemeTest.held)).toBeGreaterThan(0);
        await expect.poll(statuses).toEqual([]);
        await expect.poll(filter).toBe('none');
        expect(await ruleCss()).toEqual([]);

        await worker.evaluate(() => (globalThis as any).__ruleThemeTest.hold = false);
        await settings({detectDarkTheme: false});
        await expect.poll(filter).toContain('invert');
        await expect.poll(statuses).toEqual([expect.objectContaining({selector: SELECTOR, status: 'applied', count: 1})]);

        // Explicit extension disable/re-enable uses the same stored rule, without rewriting it.
        await settings({enabled: false});
        await expect.poll(statuses).toEqual([]);
        await expect.poll(filter).toBe('none');
        expect(await ruleCss()).toEqual([]);
        await settings({enabled: true});
        await expect.poll(filter).toContain('invert');
        await expect.poll(statuses).toEqual([expect.objectContaining({selector: SELECTOR, status: 'applied', count: 1})]);
        expect(await storedRules()).toEqual(saved);
        const [writes] = await worker.evaluate((id) => chrome.scripting.executeScript({
            target: {tabId: id},
            func: () => (globalThis as any).__ruleWrites,
        }), tabId);
        expect(writes.result).toBe(0);
    });
}

test('a replacement theme cancels the previous pending detector', async () => {
    // Capture a real theme message so both replacements address this script instance.
    await worker.evaluate(() => {
        const send = chrome.tabs.sendMessage.bind(chrome.tabs);
        chrome.tabs.sendMessage = ((id: number, message: {type: string}, ...args: unknown[]) => {
            if (message.type === 'bg-cs-add-dynamic-theme') {
                (globalThis as any).__themeMessage = message;
            }
            return (send as any)(id, message, ...args);
        }) as typeof chrome.tabs.sendMessage;
    });
    await page.goto(url);
    await expect.poll(filter).toContain('invert');
    await worker.evaluate(async (id) => {
        const message = (globalThis as any).__themeMessage;
        const detectorHints = [{target: 'body', match: ['.now-dark']}];
        for (const detectDarkTheme of [true, false]) {
            await chrome.tabs.sendMessage(id, {...message, data: {...message.data, detectDarkTheme, detectorHints}}, {frameId: 0});
        }
    }, await fixtureTabId());
    await page.evaluate(() => document.body.classList.add('now-dark'));
    // The pending observer would synchronously remove the theme before the next task.
    expect(await page.evaluate(() => sessionStorage.getItem('__darkreader__wasEnabledForHost'))).toBe('true');
    await expect.poll(filter).toContain('invert');
    expect(await statuses()).toHaveLength(1);
});

test('static mode respects a manually enabled dark site', async () => {
    await ask({type: 'ui-bg-set-theme', data: {engine: 'staticTheme'}});
    await expect.poll(async () => (await ask({type: 'ui-bg-get-data'}))?.data?.settings).toMatchObject({theme: {engine: 'staticTheme'}});
    await settings({enabledFor: [new URL(url).host], detectDarkTheme: true});
    await page.goto(url);
    await expect.poll(filter).toContain('invert');
    expect(await statuses()).toHaveLength(1);
});

test('same-document navigation drops and restores the scoped rule', async () => {
    await page.goto(url);
    await expect.poll(filter).toContain('invert');
    await page.evaluate(() => history.pushState(null, '', '/settings'));
    await expect.poll(filter).toBe('none');
    expect(await statuses()).toEqual([]);
    await page.evaluate((original) => history.replaceState(null, '', original), url);
    await expect.poll(filter).toContain('invert');
    expect(await statuses()).toHaveLength(1);
});

test('disabling, restoring and deleting a rule from another tab refreshes the page', async () => {
    await page.goto(url);
    await expect.poll(filter).toContain('invert');
    const [[key, rule]] = Object.entries(await storedRules());
    await ui.evaluate((items) => chrome.storage.local.set(items), {[key]: {...rule, enabled: false}});
    await expect.poll(filter).toBe('none');
    expect(await statuses()).toEqual([]);
    await ui.evaluate((items) => chrome.storage.local.set(items), {[key]: rule});
    await expect.poll(filter).toContain('invert');
    await ui.evaluate((id) => chrome.storage.local.remove(id), key);
    await expect.poll(filter).toBe('none');
    expect(await statuses()).toEqual([]);
});

test('context invalidation clears rule CSS and statuses', async () => {
    await page.goto(url);
    await expect.poll(filter).toContain('invert');
    await worker.evaluate((id) => chrome.scripting.executeScript({
        target: {tabId: id},
        func: () => {
            chrome.runtime.sendMessage = () => {
                throw new Error('Extension context invalidated.');
            };
            window.dispatchEvent(new Event('freeze'));
        },
    }), await fixtureTabId());
    expect(await statuses()).toEqual([]);
    expect(await ruleCss()).toEqual([]);
    expect(await filter()).toBe('none');
});

test('a late dynamic theme lock clears statuses and prevents reapplication', async () => {
    await page.goto(url);
    await expect.poll(filter).toContain('invert');
    await page.evaluate(() => {
        const color = document.createElement('meta');
        color.name = 'theme-color';
        color.content = '#ffffff';
        document.head.append(color);
    });
    await page.evaluate(() => {
        const lock = document.createElement('meta');
        lock.name = 'darkreader-lock';
        document.head.append(lock);
    });
    await expect.poll(filter).toBe('none');
    expect(await statuses()).toEqual([]);
    // Switch through a working static theme to prove the locked dynamic request was handled.
    await ask({type: 'ui-bg-set-theme', data: {engine: 'staticTheme'}});
    await expect.poll(filter).toContain('invert');
    const color = page.locator('meta[name="theme-color"]');
    await color.evaluate((meta) => meta.setAttribute('content', '#abcdef'));
    await ask({type: 'ui-bg-set-theme', data: {engine: 'dynamicTheme'}});
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('__darkreader__wasEnabledForHost'))).toBe('false');
    expect(await filter()).toBe('none');
    expect(await statuses()).toEqual([]);
    expect(await ruleCss()).toEqual([]);
    await expect(color).toHaveAttribute('content', '#abcdef');
});
