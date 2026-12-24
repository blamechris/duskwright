import {test, expect} from '@playwright/test';
import type {BrowserContext, Page} from '@playwright/test';

import {launchContext} from './harness';
import {startFixtureServers} from '../fixtures/server.mjs';
import {MAX_LIVE_KEYS} from '../../src/purity/inline/emitter';

// Eviction and the key budget (#68, ADR 0012), asserted against the real extension.
//
// The unit tests prove the engine releases what it is told to release. These prove the other
// half, which is where the leak actually lived: that removing an element from the page reaches
// the engine at all. Nothing did before; every rule an element ever needed stayed in the sheet,
// and every shadow root the page ever made stayed pinned, until a theme reset.
//
// Every count here is read from the page's own view of our adopted sheets, so it measures what
// the browser holds, not what the engine believes it holds.

const SETTLE_MS = 1500;
/** Distinct colours alive at once on inline-churn.html: 50 rows, 5 hosts, 2 parked elements. */
const LIVE_COLOURS = 57;
/**
 * 20 generations x 55 fresh colours: 1,100 declarations nobody references once their generation
 * is gone. Before eviction these 20 took about a minute (ADR 0012), because every commit
 * rewrote the growing sheet into every shadow root the page had ever made.
 */
const GENERATIONS = 20;

let servers: Awaited<ReturnType<typeof startFixtureServers>>;

test.beforeAll(async () => {
    servers = await startFixtureServers();
});

test.afterAll(async () => {
    await servers?.close();
});

interface Counts {
    /** Wall time of the step that produced these counts, when it was timed. */
    ms?: number;
    /** Tier-1 rules (`[style…] { … }`) in the document's copy of our inline sheet. */
    documentRules: number;
    /** DOM nodes the renderer holds after a forced GC, detached ones included. */
    nodes: number;
    /** JS heap in use after a forced GC, in KiB. */
    heapKiB: number;
}

/**
 * Count tier-1 inline rules in the document's adopted sheets, descending into grouping rules.
 *
 * A tier-1 rule's selector starts with `[style` and its body routes the colour through a
 * `--darkreader-inline-*` marker (ADR 0006 D4), which every property these fixtures use has.
 * Both halves matter: the inversion slot carries catalog selectors such as
 * `[style*="background:url"]`, and counting those would put a constant under every number.
 */
async function documentRuleCount(page: Page): Promise<number> {
    return page.evaluate(() => {
        let n = 0;
        const walk = (rules: CSSRuleList) => {
            for (const rule of Array.from(rules)) {
                // Checked before `cssRules`: with CSS nesting a style rule has one too.
                if ('selectorText' in rule) {
                    const style = rule as CSSStyleRule;
                    if (style.selectorText.startsWith('[style') && style.cssText.includes('--darkreader-inline-')) {
                        n++;
                    }
                } else if ('cssRules' in rule) {
                    walk((rule as CSSGroupingRule).cssRules);
                }
            }
        };
        for (const sheet of Array.from(document.adoptedStyleSheets)) {
            walk(sheet.cssRules);
        }
        return n;
    });
}

async function measure(context: BrowserContext, page: Page): Promise<Counts> {
    const cdp = await context.newCDPSession(page);
    try {
        await cdp.send('HeapProfiler.collectGarbage');
        const dom = await cdp.send('Memory.getDOMCounters') as {nodes: number};
        const heap = await cdp.send('Runtime.getHeapUsage') as {usedSize: number};
        return {
            documentRules: await documentRuleCount(page),
            nodes: dom.nodes,
            heapKiB: Math.round(heap.usedSize / 1024),
        };
    } finally {
        await cdp.detach();
    }
}

async function openFixture(context: BrowserContext, file: string): Promise<Page> {
    const page = await context.newPage();
    await page.goto(`${servers.pagesOrigin}/${file}`, {waitUntil: 'load'});
    await page.waitForTimeout(SETTLE_MS);
    return page;
}

function report(label: string, counts: Counts): void {
    // Recorded on the test so the numbers survive in the report, not just the console.
    test.info().annotations.push({type: label, description: JSON.stringify(counts)});
    console.log(`[inline-eviction] ${label}: ${JSON.stringify(counts)}`);
}

/** Relative luminance-ish: themed text on this fixture goes from near-black to light. */
function isLight(rgb: string): boolean {
    const [r, g, b] = (rgb.match(/\d+/g) ?? []).map(Number);
    return (r + g + b) / 3 > 128;
}

test('rules for removed elements are dropped, in light DOM and in shadow roots', async () => {
    const context = await launchContext(true);
    try {
        const page = await openFixture(context, 'inline-churn.html');
        await page.evaluate(() => (window as any).churn(1));
        await page.waitForTimeout(SETTLE_MS);
        const one = await measure(context, page);
        report('after 1 generation', one);
        expect(one.documentRules).toBe(LIVE_COLOURS);

        const started = Date.now();
        await page.evaluate((n) => (window as any).churn(n), GENERATIONS);
        const ms = Date.now() - started;
        await page.waitForTimeout(SETTLE_MS);
        const many = {...await measure(context, page), ms};
        report(`after ${GENERATIONS + 1} generations`, many);

        expect(many.documentRules, 'rules for removed elements stayed in the sheet').toBe(LIVE_COLOURS);
        // Before eviction these 20 generations took about a minute. Generous, so a slow runner
        // passes; the quadratic shape it guards against misses it by a wide margin.
        expect(many.ms, 'churn took too long: is every commit rewriting a growing sheet again?').toBeLessThan(30_000);
        // Node counts are reported, not asserted. The inline engine no longer holds a discarded
        // shadow root, but upstream's adopted-sheet manager and style watcher still do; see the
        // follow-up named in ADR 0012.

        // Still themed after all that: eviction must not take the live rows' rules with it.
        const live = await page.evaluate(() => getComputedStyle(document.querySelector('#list .row')!).color);
        expect(isLight(live), `live row not themed (${live})`).toBe(true);
        const inShadow = await page.evaluate(() => {
            const host = document.querySelector('#hosts > div')!;
            return getComputedStyle(host.shadowRoot!.querySelector('span')!).color;
        });
        expect(isLight(inShadow), `live shadow span not themed (${inShadow})`).toBe(true);
    } finally {
        await context.close();
    }
});

test('a discarded shadow root\'s sheet stops receiving rules (#88)', async () => {
    // Before, the engine kept every shadow root's sheet it ever attached and rewrote all of
    // them on every commit. A discarded root's sheet must stay as it was when it was dropped.
    const context = await launchContext(true);
    try {
        const page = await openFixture(context, 'inline-churn.html');
        await page.evaluate(async () => {
            await (window as any).churn(1);
            (window as any).keepHost();
            await (window as any).churn(2);
        });
        await page.waitForTimeout(SETTLE_MS);
        const result = await page.evaluate(() => {
            const kept = (window as any).keptHost as Element;
            const text = Array.from(kept.shadowRoot!.adoptedStyleSheets)
                .flatMap((sheet) => Array.from(sheet.cssRules).map((rule) => rule.cssText))
                .join('\n');
            const liveColour = document.querySelector('#list .row')!.getAttribute('style')!;
            const ownColour = kept.shadowRoot!.querySelector('span')!.getAttribute('style')!;
            return {kept: kept.isConnected, hasLiveColour: text.includes(liveColour), hasOwnColour: text.includes(ownColour)};
        });
        expect(result.kept, 'the fixture should have discarded the kept host').toBe(false);
        expect(result.hasOwnColour, 'the kept sheet should still hold the rules it had when dropped').toBe(true);
        expect(result.hasLiveColour, 'a discarded shadow root still receives every commit').toBe(false);
    } finally {
        await context.close();
    }
});

test('the key table holds its budget when the page keeps too many declarations alive', async () => {
    const context = await launchContext(true);
    try {
        const page = await openFixture(context, 'inline-churn.html');
        await page.evaluate((n) => (window as any).flood(n), MAX_LIVE_KEYS + 1000);
        await page.waitForTimeout(SETTLE_MS);
        const flooded = await measure(context, page);
        report('flooded past the budget', flooded);
        // Exactly full: the 2 parked colours plus as many flooded ones as fit.
        expect(flooded.documentRules).toBe(MAX_LIVE_KEYS);

        await page.evaluate(() => (window as any).clearFlood());
        await page.waitForTimeout(SETTLE_MS);
        const cleared = await measure(context, page);
        report('flood removed', cleared);
        // The two parked elements are all that is left.
        expect(cleared.documentRules).toBe(2);
    } finally {
        await context.close();
    }
});

test('an element and a shadow host the page detaches and puts back are themed again', async () => {
    // The hazard in #88's scoping note: forgetting a removed element is only safe if a
    // re-inserted one is rediscovered. Upstream remembered discovered nodes in a WeakSet, so a
    // released node that came back would have stayed unthemed for good.
    const context = await launchContext(true);
    try {
        const page = await openFixture(context, 'inline-churn.html');
        const read = () => page.evaluate(() => ({
            parked: getComputedStyle(document.getElementById('parked')!).color,
            inShadow: getComputedStyle(document.getElementById('parked-host')!.shadowRoot!.getElementById('in-shadow')!).color,
        }));
        const before = await read();
        expect(isLight(before.parked) && isLight(before.inShadow), JSON.stringify(before)).toBe(true);

        await page.evaluate(() => (window as any).park());
        await page.waitForTimeout(SETTLE_MS);
        expect(await documentRuleCount(page), 'parked elements kept their rules').toBe(0);

        await page.evaluate(() => (window as any).restore());
        await page.waitForTimeout(SETTLE_MS);
        const after = await read();
        expect(isLight(after.parked), `restored element not themed (${after.parked})`).toBe(true);
        expect(isLight(after.inShadow), `restored shadow content not themed (${after.inShadow})`).toBe(true);
        expect(await documentRuleCount(page)).toBe(2);
    } finally {
        await context.close();
    }
});

test('virtualized-table: the key count stays bounded across a full scroll', async () => {
    // #68's acceptance fixture. Each row and cell is replaced on every scroll frame. It passed
    // before eviction too: its themed declarations are four colours every row shares, and the
    // 4,009 keys #68 counted were declarations such as `top:…px` that never become rules. The
    // churn test above is the one that fails without eviction.
    const context = await launchContext(true);
    try {
        const page = await openFixture(context, 'virtualized-table.html');
        const start = await measure(context, page);
        await page.evaluate(async () => {
            const grid = document.getElementById('grid')!;
            const max = grid.scrollHeight - grid.clientHeight;
            for (let frame = 1; frame <= 60; frame++) {
                grid.scrollTop = Math.round((max * frame) / 60);
                await new Promise((resolve) => requestAnimationFrame(resolve));
            }
        });
        await page.waitForTimeout(SETTLE_MS);
        const end = await measure(context, page);
        report('virtualized-table before scroll', start);
        report('virtualized-table after full scroll', end);
        expect(end.documentRules).toBeGreaterThan(0);
        expect(end.documentRules).toBeLessThanOrEqual(start.documentRules);
    } finally {
        await context.close();
    }
});

test('dense-inline-styles fits inside the budget, so the corpus count case is never refused', async () => {
    // ADR 0012 D5 sets the budget just above this fixture. If the engine starts deriving more
    // keys per element, this fails before a real page with that shape starts losing theming.
    const context = await launchContext(true);
    try {
        const page = await openFixture(context, 'dense-inline-styles.html');
        const counts = await measure(context, page);
        report('dense-inline-styles', counts);
        expect(counts.documentRules).toBeGreaterThan(0);
        expect(counts.documentRules).toBeLessThan(MAX_LIVE_KEYS);
    } finally {
        await context.close();
    }
});
