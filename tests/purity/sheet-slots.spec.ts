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
const DOC_PROBE = {selector: '.doc', authored: 'rgb(34, 34, 34)'};

let servers: Awaited<ReturnType<typeof startFixtureServers>>;

test.beforeAll(async () => {
    servers = await startFixtureServers();
});

test.afterAll(async () => {
    await servers?.close();
});

interface Probe {
    /** An element whose authored colour a theme must change, found with `document.querySelector`. */
    selector: string;
    /** Its authored computed colour, so "themed" means "no longer this". */
    authored: string;
}

async function open(file: string, probe?: Probe): Promise<{page: Page; close: () => Promise<void>}> {
    const withExtension = probe !== undefined;
    const context = await launchContext(withExtension);
    const page = await context.newPage();
    await page.goto(`${servers.pagesOrigin}/${file}`, {waitUntil: 'load'});
    if (probe) {
        // A cold context sometimes loads the first page before the extension's background has
        // started, and that page is then never themed. Wait until the probe's colour is no longer
        // its authored value (so an override the engine wrote has landed, not merely a static
        // style); if that never happens, reload ONCE and record that it did, so the run says
        // "slow start" rather than hiding it. A page that is still unthemed after the reload fails.
        const themed = () => page.waitForFunction(
            ([sel, authored]) => {
                const el = document.querySelector(sel);
                return el !== null && getComputedStyle(el).color !== authored;
            },
            [probe.selector, probe.authored] as const,
            {timeout: 10_000},
        );
        try {
            await themed();
        } catch {
            const note = `${file}: cold-start reload (probe ${probe.selector} still ${probe.authored} after 10s)`;
            console.warn(note);
            test.info().annotations.push({type: 'cold-start-reload', description: note});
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
    const {page, close} = await open('adopted-reassign.html', DOC_PROBE);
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
    const control = await open('adopted-reassign.html');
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
    const {page, close} = await open('sheet-order-pin.html', {selector: '.ref', authored: 'rgb(17, 17, 17)'});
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
    const {page, close} = await open('import-chain.html', {selector: '.ref-blue', authored: 'rgb(0, 0, 200)'});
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

async function recovers(call: 'reassignDocument' | 'reassignShadow', touch: 'touchDocumentStyle' | 'touchShadowStyle', selector: string, adoptedSelector: string, rootIsShadow: boolean) {
    const {page, close} = await open('adopted-reassign.html', DOC_PROBE);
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
        // The adopted-sheet override path recovers too: the page's own adopted sheet is still
        // themed, and the reassignment left no stale override behind.
        const adopted = (await colors(page, [adoptedSelector]))[adoptedSelector];
        expect(lightness(adopted), `${adoptedSelector} was not themed after the reassignment (${adopted})`).toBeGreaterThan(90);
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
    await recovers('reassignDocument', 'touchDocumentStyle', '.doc', '.ad', false);
});

test('theming recovers after the page reassigns a shadow root\'s adoptedStyleSheets and changes a style', async () => {
    await recovers('reassignShadow', 'touchShadowStyle', 'shadow:.sh', 'shadow:.sha', true);
});

// A page `<style>` that arrives AFTER theming and lands BEFORE a managed one must get its slot
// before that one's, so the later-in-document style still wins the tie. `findSlotInsertIndex`
// is unit-tested with numbers; this is the real `compareDocumentPosition` and the painted result.
test('a <style> the page inserts before a managed one is ordered by document position', async () => {
    const {page, close} = await open('sheet-order-runtime.html', {selector: '.ref-red', authored: 'rgb(204, 0, 0)'});
    try {
        const before = await colors(page, ['.ins', '.ref-red', '.ref-blue']);
        expect(before['.ins'], 'precondition: the only style for .ins is red').toBe(before['.ref-red']);

        await page.evaluate(() => (window as any).insertBeforeExisting());
        await page.waitForTimeout(SETTLE_MS);

        // Document order is now: inserted (blue), existing (red). Red is later, so red wins.
        const after = await colors(page, ['.ins', '.ref-red', '.ref-blue']);
        expect(after['.ref-red']).not.toBe(after['.ref-blue']);
        expect(after['.ins'], 'the later-in-document <style> (red) must win; blue means the new slot landed after it').toBe(after['.ref-red']);
    } finally {
        await close();
    }
});

test('a managed <style> the page moves has its override re-seated to the new document order', async () => {
    const {page, close} = await open('sheet-order-runtime.html', {selector: '.ref-red', authored: 'rgb(204, 0, 0)'});
    try {
        const before = await colors(page, ['.mov', '.ref-red', '.ref-blue']);
        // Document order: red, blue. Blue is later and wins.
        expect(before['.mov'], 'precondition: the later <style> (blue) wins').toBe(before['.ref-blue']);

        await page.evaluate(() => (window as any).moveBlueBeforeRed());
        await page.waitForTimeout(SETTLE_MS);

        // Document order is now: blue, red. Red is later and must win.
        const after = await colors(page, ['.mov', '.ref-red', '.ref-blue']);
        expect(after['.mov'], 'after the move the red <style> is later and must win').toBe(after['.ref-red']);
    } finally {
        await close();
    }
});

// ADR 0008 D-C. The fallback, user-agent and text styles used to sit first in <head>, so every
// page rule beat them. In the owned sheet they sort after every page sheet, so their normal
// declarations live in `@layer duskwright-base` (every unlayered page declaration beats them)
// and their `!important` declarations are lifted out, unlayered, ahead of the sync slots.
//
// The fixture's page rules have the same specificity as the base rules they compete with, so
// only layering decides. If the base were unlayered, `a.page` and `mark.page` would take the base
// colour; if its important half stayed in the layer, `html` would paint the base colour.
test('D-C: layered base normal declarations lose to equal-specificity page rules', async () => {
    const {page, close} = await open('base-layer-cascade.html', {selector: '.ref-parent', authored: 'rgb(204, 0, 0)'});
    try {
        const c = await colors(page, ['a.page', 'mark.plain', 'mark.page', 'mark.lay']);
        expect(c['a.page'], 'an unlayered page `a{color:Mark}` must beat the layered base `a{color:…}`').toBe('rgb(255, 255, 0)');
        expect(c['mark.plain'], 'precondition: the base colours a mark nothing else styles').not.toBe('rgb(255, 255, 0)');
        expect(c['mark.page'], 'an unlayered page declaration must beat the layered base').toBe('rgb(255, 255, 0)');
        // This one holds with the base layered or not (layer order alone puts the base after `pg`);
        // it pins that a layered page declaration does not leak through.
        expect(c['mark.lay'], 'the base layer is declared after the page layer, so the base wins').toBe(c['mark.plain']);
    } finally {
        await close();
    }
});

test('D-C: the sync override of a page !important beats the base !important', async () => {
    const {page, close} = await open('base-layer-cascade.html', {selector: '.ref-parent', authored: 'rgb(204, 0, 0)'});
    try {
        const {html, body} = await page.evaluate(() => ({
            html: getComputedStyle(document.documentElement).backgroundColor,
            body: getComputedStyle(document.body).backgroundColor,
        }));
        // `body` has no page background, so it shows the base's layered normal `html, body`
        // background (modified white) — the same colour the base `!important` on `html` would paint.
        // `html` is the page's `#ff0000 !important`, modified by the sync override: a dark red.
        const [r, g, b] = html.match(/\d+/g)!.map(Number);
        expect(html, 'html must not paint the base colour: the sync !important lost to the base').not.toBe(body);
        expect(html, 'html must not paint the raw page red').not.toBe('rgb(255, 0, 0)');
        expect(r, `html background ${html} should be a themed red`).toBeGreaterThan(g + 20);
        expect(r).toBeGreaterThan(b + 20);
        expect(lightness(html), `html background ${html} should be dark`).toBeLessThan(90);
    } finally {
        await close();
    }
});
