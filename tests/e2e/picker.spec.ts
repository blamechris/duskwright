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
// How the generator quotes the same selector.
const GENERATED_SIBLING = '[data-testid="results-panel"]';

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

test('events the page dispatches itself do not pick: nothing is stored, the overlay stays', async () => {
    await togglePicker();
    await expect(page.locator(HOST)).toHaveCount(1);
    const point = await hoverTarget();
    await page.evaluate(({x, y}) => {
        const target = document.elementFromPoint(x, y)!;
        target.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, clientX: x, clientY: y}));
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
    }, point);

    await expect(page.locator(HOST)).toHaveCount(1);
    expect(await storedRules()).toHaveLength(0);
    // The picker is still live: a real click afterwards picks.
    await page.mouse.click(point.x, point.y);
    await expect(page.locator(HOST)).toHaveCount(0);
    await expect.poll(async () => (await storedRules()).length).toBe(1);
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

// Keyboard traversal. The overlay lives in a closed shadow root, so the highlight is read through
// CDP: DOM.getDocument with pierce:true includes closed shadow roots.

interface CdpNode {
    nodeName: string;
    attributes?: string[];
    children?: CdpNode[];
    shadowRoots?: CdpNode[];
    nodeValue?: string;
}

function findNode(node: CdpNode, pred: (n: CdpNode) => boolean): CdpNode | null {
    if (pred(node)) {
        return node;
    }
    for (const child of [...(node.shadowRoots ?? []), ...(node.children ?? [])]) {
        const found = findNode(child, pred);
        if (found) {
            return found;
        }
    }
    return null;
}

const attr = (n: CdpNode, name: string): string => {
    const a = n.attributes ?? [];
    const i = a.findIndex((v, idx) => idx % 2 === 0 && v === name);
    return i < 0 ? '' : a[i + 1];
};

const textOf = (n: CdpNode): string => (n.nodeName === '#text' ? n.nodeValue ?? '' : (n.children ?? []).map(textOf).join(''));

async function readHighlight(): Promise<{box: {x: number; y: number; width: number; height: number}; label: string}> {
    const cdp = await context.newCDPSession(page);
    try {
        const {root} = await cdp.send('DOM.getDocument', {depth: -1, pierce: true}) as {root: CdpNode};
        const host = findNode(root, (n) => attr(n, 'id') === 'duskwright-host');
        const shadow = host?.shadowRoots?.[0];
        expect(shadow, 'closed shadow root exposed through CDP pierce').toBeTruthy();
        const [box, label] = shadow!.children!;
        const style = attr(box, 'style');
        const px = (prop: string) => parseFloat(new RegExp(`(?:^|;)\\s*${prop}:\\s*([-\\d.]+)px`).exec(style)![1]);
        return {box: {x: px('left'), y: px('top'), width: px('width'), height: px('height')}, label: textOf(label)};
    } finally {
        await cdp.detach();
    }
}

async function expectHighlight(selector: string, labelPart: string): Promise<void> {
    const expected = (await page.locator(selector).first().boundingBox())!;
    await expect.poll(async () => {
        const {box, label} = await readHighlight();
        const close = (a: number, b: number) => Math.abs(a - b) <= 1;
        return close(box.x, expected.x) && close(box.y, expected.y) && close(box.width, expected.width)
            && close(box.height, expected.height) && label.includes(labelPart);
    }, {message: `highlight on ${selector} with label containing ${labelPart}`}).toBe(true);
}

test('arrow keys walk the DOM, the highlight and label follow', async () => {
    await togglePicker();
    await hoverTarget();
    await expectHighlight(TARGET, '#site-header');

    await page.keyboard.press('ArrowLeft');
    await expectHighlight('p', 'p\n');
    await page.keyboard.press('ArrowRight');
    await expectHighlight(TARGET, '#site-header');
    await page.keyboard.press('ArrowRight');
    await expectHighlight(SIBLING, GENERATED_SIBLING);
    await page.keyboard.press('ArrowUp');
    await expectHighlight('body', 'body');
    await page.keyboard.press('ArrowDown');
    await expectHighlight('h1', 'h1');
});

test('Enter commits the keyboard-selected element', async () => {
    await togglePicker();
    await hoverTarget();
    await page.keyboard.press('ArrowRight');
    await expectHighlight(SIBLING, GENERATED_SIBLING);
    await page.keyboard.press('Enter');

    await expect(page.locator(HOST)).toHaveCount(0);
    const rules = await storedRules();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({selector: GENERATED_SIBLING, treatment: 'invert', source: 'user'});
});

test('the page sees none of the handled keys while the picker is active, and sees them after', async () => {
    await page.evaluate(() => {
        const w = window as any;
        w.__keys = 0;
        const count = (e: Event) => {
            if (/^Arrow|^Enter$/.test((e as KeyboardEvent).key)) {
                w.__keys++;
            }
        };
        for (const type of ['keydown', 'keyup']) {
            document.addEventListener(type, count, true);
            window.addEventListener(type, count);
        }
    });
    await togglePicker();
    await hoverTarget();
    for (const k of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'ArrowRight']) {
        await page.keyboard.press(k);
    }
    await page.keyboard.press('Enter');
    await expect(page.locator(HOST)).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__keys)).toBe(0);

    await page.keyboard.press('ArrowRight');
    // keydown and keyup, each counted by the document capture and the window listener.
    expect(await page.evaluate(() => (window as any).__keys)).toBe(4);
});
