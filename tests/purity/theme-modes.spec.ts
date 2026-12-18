import {test, expect} from '@playwright/test';
import type {BrowserContext} from '@playwright/test';

import {launchContext, captureIn} from './harness';
import type {PuritySnapshot} from './harness';
import {attributableToExtension} from './diff';
import {describeViolation} from './ownership';
import {startFixtureServers} from '../fixtures/server.mjs';

// The corpus in purity.spec.ts runs the default engine (dynamic) only. Static theme and the two
// filter modes are separate code paths with their own delivery, so each gets its own run here:
// switch the engine through the extension's own message API, load a fixture, and assert both
// halves of the contract — nothing observable written to the page, and the page really themed.

const SETTLE_MS = 2200;

const ENGINES = [
    {engine: 'staticTheme', label: 'static'},
    {engine: 'cssFilter', label: 'filter'},
    {engine: 'svgFilter', label: 'filter+'},
] as const;

const FIXTURES = ['static-plain.html', 'forms-and-tables.html', 'css-variables.html'];

let servers: Awaited<ReturnType<typeof startFixtureServers>>;

test.beforeAll(async () => {
    servers = await startFixtureServers();
});

test.afterAll(async () => {
    await servers?.close();
});

/** Select the theme engine from an extension page, the only sender the background accepts. */
async function setEngine(context: BrowserContext, engine: string): Promise<void> {
    let [worker] = context.serviceWorkers();
    worker ??= await context.waitForEvent('serviceworker');
    const origin = `chrome-extension://${new URL(worker.url()).host}`;
    const ui = await context.newPage();
    type Reply = {data?: {settings?: {theme?: {engine: string}}}} | undefined;
    const ask = (message: object) => ui.evaluate(
        (m) => chrome.runtime.sendMessage(m).catch(() => undefined),
        message,
    ).catch(() => undefined) as Promise<Reply>;

    // The background answers nothing until its startup barrier opens, and the popup page throws
    // if it loads before then; reload until a settings read succeeds instead of sleeping.
    await expect.poll(async () => {
        await ui.goto(`${origin}/ui/popup/index.html`, {waitUntil: 'load'});
        return Boolean((await ask({type: 'ui-bg-get-data'}))?.data?.settings);
    }, {message: 'background never became ready'}).toBe(true);

    await ask({type: 'ui-bg-set-theme', data: {engine}});
    // The setting is persisted asynchronously; read it back rather than sleeping.
    await expect.poll(async () => (await ask({type: 'ui-bg-get-data'}))?.data?.settings?.theme?.engine).toBe(engine);
    await ui.close();
}

async function captureWithEngine(url: string, engine: string): Promise<PuritySnapshot> {
    const context = await launchContext(true);
    try {
        await setEngine(context, engine);
        return await captureIn(context, url, SETTLE_MS);
    } finally {
        await context.close();
    }
}

async function captureClean(url: string): Promise<PuritySnapshot> {
    const context = await launchContext(false);
    try {
        return await captureIn(context, url, SETTLE_MS);
    } finally {
        await context.close();
    }
}

for (const {engine, label} of ENGINES) {
    for (const file of FIXTURES) {
        test(`${label} mode: ${file} is themed with no page-DOM mutation`, async () => {
            const url = `${servers.pagesOrigin}/${file}`;
            const treated = await captureWithEngine(url, engine);
            const control = await captureClean(url);

            // Theming applied. Static recolours elements; the filter modes filter the root.
            if (engine === 'staticTheme') {
                expect(treated.computed.body, 'static theme changed no colours').not.toBe(control.computed.body);
            } else {
                expect(control.computed.htmlFilter, 'control page should be unfiltered').toBe('none');
                expect(treated.computed.htmlFilter, `${label} mode applied no filter to <html>`).not.toBe('none');
            }

            // The filter reference must resolve, not merely parse: a filter whose url() cannot
            // be loaded computes to a non-`none` value and renders nothing. A page that was
            // light must come out dark, measured in the rendered pixels.
            if (engine !== 'staticTheme') {
                expect(treated.cornerRed, `${label} filter did not render dark`).toBeLessThan(128);
            }

            // No mutation observed by the page, transient or final. Stricter than the corpus
            // spec: that one lets the extension add its own <style> under <head>/<html>, and
            // these modes have no such allowance — any record the control did not produce fails.
            const residue = attributableToExtension(treated.mutations, control.mutations);
            expect(residue.map(describeViolation), 'page observed extension mutations').toEqual([]);

            // Nothing of ours left in the serialized page, and the page's own sheets are unchanged.
            expect(treated.html).toBe(control.html);
            expect(treated.stylesheets.documentSheets).toBe(control.stylesheets.documentSheets);
        });
    }
}

// The filter reference is a data: URL. csp-strict.html's `default-src 'self'` gives it no
// `img-src` that allows data:, yet Chromium still resolves the filter (measured, PR #116): CSS
// filter references are not subject to img-src. Guard that, since filter+ would otherwise
// silently render unthemed on pages with a strict CSP.
for (const {engine, label} of ENGINES.filter((e) => e.engine !== 'staticTheme')) {
    test(`${label} mode: renders dark under a strict page CSP`, async () => {
        const url = `${servers.pagesOrigin}/csp-strict.html`;
        const control = await captureClean(url);
        const treated = await captureWithEngine(url, engine);
        expect(control.cornerRed, 'control page should be light').toBeGreaterThan(128);
        expect(treated.cornerRed, `${label} did not render dark under strict CSP`).toBeLessThan(128);
    });
}
