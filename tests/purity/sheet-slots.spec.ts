import {test, expect} from '@playwright/test';
import type {Page} from '@playwright/test';

import {launchContext} from './harness';
import {startFixtureServers} from '../fixtures/server.mjs';

// Sheet-level theming through the owned sheet (ADR 0008).
//
// `purity.spec.ts` proves the extension leaves the page alone, and zero mutations is trivially
// achievable by theming nothing. These assert the other half: page `<style>` and `<link>` sheets
// still come out themed, in the right cascade order, and the theming survives a page that
// reassigns `adoptedStyleSheets`. Every assertion is a computed colour.

const SETTLE_MS = 2200;

let servers: Awaited<ReturnType<typeof startFixtureServers>>;

test.beforeAll(async () => {
    servers = await startFixtureServers();
});

test.afterAll(async () => {
    await servers?.close();
});

async function open(file: string, withExtension = true): Promise<{page: Page; close: () => Promise<void>}> {
    const context = await launchContext(withExtension);
    const page = await context.newPage();
    await page.goto(`${servers.pagesOrigin}/${file}`, {waitUntil: 'load'});
    if (withExtension) {
        // A cold context sometimes loads the first page before the extension's background has
        // started, and that page is then never themed. Wait for the page background to change;
        // if it does not, reload once, so a slow start reads as slow rather than "not themed".
        const themed = () => page.waitForFunction(
            () => getComputedStyle(document.documentElement).backgroundColor !== 'rgba(0, 0, 0, 0)',
            null,
            {timeout: 10_000},
        );
        try {
            await themed();
        } catch {
            await page.reload({waitUntil: 'load'});
            await themed();
        }
    }
    await page.waitForTimeout(SETTLE_MS);
    return {page, close: () => context.close()};
}

/** Computed `color` per selector. Selectors starting with `shadow:` are looked up in #host's shadow root. */
async function colors(page: Page, selectors: string[]): Promise<Record<string, string>> {
    return page.evaluate((list) => {
        const out: Record<string, string> = {};
        for (const sel of list) {
            const el = sel.startsWith('shadow:')
                ? document.getElementById('host')!.shadowRoot!.querySelector(sel.slice(7))
                : document.querySelector(sel);
            out[sel] = el ? getComputedStyle(el).color : '<<missing>>';
        }
        return out;
    }, selectors);
}

function lightness(colour: string): number {
    const m = colour.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!m) {
        return -1;
    }
    return 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
}

test('page <style> sheets are themed: text on a light page comes out light', async () => {
    const {page, close} = await open('adopted-reassign.html');
    try {
        const c = await colors(page, ['.doc', '.ad', 'shadow:.sh', 'shadow:.sha']);
        // Authored #c00 (luma ~61) and #111 would stay dark if nothing themed them; a dark theme
        // lifts the text. The control run proves the authored values really are dark.
        for (const [sel, colour] of Object.entries(c)) {
            expect(lightness(colour), `${sel} ${colour} was not themed`).toBeGreaterThan(90);
        }
    } finally {
        await close();
    }
    const control = await open('adopted-reassign.html', false);
    try {
        const c = await colors(control.page, ['.doc', '.ad', 'shadow:.sh', 'shadow:.sha']);
        for (const [sel, colour] of Object.entries(c)) {
            expect(lightness(colour), `control ${sel} ${colour} should be dark`).toBeLessThan(90);
        }
    } finally {
        await control.close();
    }
});

test('D3 pin: overrides sit after every page sheet, so an override beats a refused later declaration', async () => {
    // Sheet A: `.pin{color:#111}` (themed). Sheet B, later: `.pin{color:Mark}`, which the engine
    // does not recognise, so it emits nothing for it. Upstream's A A' B B' order painted B's raw
    // `Mark` (yellow). The owned sheet orders every override after every page sheet, so A's
    // override wins and `.pin` paints what `.ref` paints.
    // Deliberate behaviour change; see ADR 0007 D3 and ADR 0008.
    const {page, close} = await open('sheet-order-pin.html');
    try {
        const c = await colors(page, ['.pin', '.ref']);
        expect(c['.pin'], 'D3: the override of sheet A should win over the refused declaration in sheet B').toBe(c['.ref']);
        expect(c['.pin'], 'D3: .pin must not have taken the refused declaration\'s raw colour').not.toBe('rgb(255, 255, 0)');
        expect(lightness(c['.pin'])).toBeGreaterThan(90);
    } finally {
        await close();
    }
});

test('an @import chain keeps import order after it resolves: import, own rule, later sheet', async () => {
    const {page, close} = await open('import-chain.html');
    try {
        const c = await colors(page, ['.imp', '.late', '.ref-blue', '.ref-red', '.ref-green']);
        expect(c['.ref-blue']).not.toBe(c['.ref-red']);
        expect(c['.ref-blue']).not.toBe(c['.ref-green']);
        // The importing sheet's own rule follows the import: blue beats the imported red.
        expect(c['.imp'], '.imp should take the importing sheet\'s rule, not the import\'s').toBe(c['.ref-blue']);
        // A later sheet follows both: green beats the imported red.
        expect(c['.late'], '.late should take the later sheet\'s rule').toBe(c['.ref-green']);
    } finally {
        await close();
    }
});

async function recovers(call: 'reassignDocument' | 'reassignShadow', touch: 'touchDocumentStyle' | 'touchShadowStyle', selector: string, rootIsShadow: boolean) {
    const {page, close} = await open('adopted-reassign.html');
    try {
        const themed = (await colors(page, [selector]))[selector];
        expect(lightness(themed), `${selector} was not themed to begin with (${themed})`).toBeGreaterThan(90);

        const lengths = await page.evaluate(([fn, shadow]) => {
            const root = shadow ? document.getElementById('host')!.shadowRoot! : document;
            const before = root.adoptedStyleSheets.length;
            (window as any)[fn as string]();
            return [before, root.adoptedStyleSheets.length];
        }, [call, rootIsShadow] as const);
        // Our sheet was in the array and the reassignment dropped it.
        expect(lengths[1], 'the reassignment should have dropped the extension\'s sheet').toBeLessThan(lengths[0]);

        // The page changes a style; the next render must re-append our sheet.
        await page.evaluate((fn) => (window as any)[fn as string](), touch);
        await page.waitForTimeout(SETTLE_MS);

        const after = (await colors(page, [selector]))[selector];
        expect(lightness(after), `${selector} was not re-themed after the page reassigned the array (${after})`).toBeGreaterThan(90);
        const restored = await page.evaluate((shadow) => {
            const root = shadow ? document.getElementById('host')!.shadowRoot! : document;
            return root.adoptedStyleSheets.length;
        }, rootIsShadow);
        expect(restored).toBe(lengths[0]);
    } finally {
        await close();
    }
}

test('theming recovers after the page reassigns document.adoptedStyleSheets and changes a style', async () => {
    await recovers('reassignDocument', 'touchDocumentStyle', '.doc', false);
});

test('theming recovers after the page reassigns a shadow root\'s adoptedStyleSheets and changes a style', async () => {
    await recovers('reassignShadow', 'touchShadowStyle', 'shadow:.sh', true);
});
