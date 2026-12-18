import {test, expect} from '@playwright/test';
import type {BrowserContext, Page} from '@playwright/test';

import {launchContext} from './harness';
import {startFixtureServers} from '../fixtures/server.mjs';

// ADR 0002 C2: the MAIN-world proxy is allowed only as an observation-only exception. The
// purity corpus asserts that it writes nothing; it cannot see what page JavaScript OBSERVES
// through the patched functions. This spec runs the same probe in a page with and without the
// extension and requires identical results: return values, thrown exceptions (name and
// message), and unhandled rejections.

const PROXY_FLAG = "Symbol.for('__darkreader__proxyInjected')";
// css-in-js.html is a fixture the engine themes, so the dynamic-theme path runs and installs
// the proxy. The proxy is NOT installed on pages the engine leaves alone.
const FIXTURE = 'css-in-js.html';

let servers: Awaited<ReturnType<typeof startFixtureServers>>;

test.beforeAll(async () => {
    servers = await startFixtureServers();
});

test.afterAll(async () => {
    await servers?.close();
});

async function open(context: BrowserContext, init?: string): Promise<Page> {
    const page = await context.newPage();
    if (init) {
        await page.addInitScript(init);
    }
    await page.goto(`${servers.pagesOrigin}/${FIXTURE}`, {waitUntil: 'load'});
    return page;
}

async function withPage<T>(withExtension: boolean, init: string | undefined, fn: (page: Page) => Promise<T>): Promise<T> {
    const context = await launchContext(withExtension);
    try {
        const page = await open(context, init);
        if (withExtension) {
            // The proxy installs when the dynamic theme starts, after load. Probing before that
            // would compare two unpatched pages and pass vacuously.
            await expect.poll(() => page.evaluate(`globalThis[${PROXY_FLAG}] === true`), {
                message: 'the MAIN-world proxy never installed',
            }).toBe(true);
        }
        return await fn(page);
    } finally {
        await context.close();
    }
}

const PROBE = `
(async () => {
    const out = {};
    const unhandled = [];
    window.addEventListener('unhandledrejection', (e) => unhandled.push(String(e.reason && e.reason.name)));
    const attempt = (fn) => {
        try {
            return {returned: String(fn())};
        } catch (e) {
            return {threw: e.name + ': ' + e.message};
        }
    };
    const style = document.createElement('style');
    style.textContent = 'p{color:red}';
    document.head.appendChild(style);
    const sheet = style.sheet;
    out.insertRule = attempt(() => sheet.insertRule('a{color:blue}', 0));
    out.insertRuleNoArgs = attempt(() => sheet.insertRule());
    out.addRule = attempt(() => sheet.addRule('b', 'color:green'));
    out.addRuleNoArgs = attempt(() => sheet.addRule());
    out.deleteRuleNoArgs = attempt(() => sheet.deleteRule());
    out.rulesAfterDeleteRuleNoArgs = sheet.cssRules.length;
    out.deleteRuleOutOfRange = attempt(() => sheet.deleteRule(99));
    out.removeRuleOutOfRange = attempt(() => sheet.removeRule(99));
    const constructed = new CSSStyleSheet();
    out.replaceSync = attempt(() => constructed.replaceSync('i{color:red}'));
    out.replaceSyncNoArgs = attempt(() => constructed.replaceSync());
    // A non-constructed sheet makes replace() reject; the page handles it, so nothing may be
    // left unhandled by the extension.
    await sheet.replace('x{}').catch((e) => { out.replaceRejection = e.name; });
    out.attachShadowNoArgs = attempt(() => document.createElement('div').attachShadow());
    out.attachShadow = attempt(() => document.createElement('div').attachShadow({mode: 'open'}).mode);
    out.defineInvalidName = attempt(() => customElements.define('nodash', class extends HTMLElement {}));
    out.defineNoArgs = attempt(() => customElements.define());
    out.defineOneArg = attempt(() => customElements.define('x-one'));
    out.defineValid = attempt(() => customElements.define('x-valid', class extends HTMLElement {}));
    out.setProperty = attempt(() => sheet.cssRules[0].style.setProperty('color', 'pink'));
    await new Promise((r) => setTimeout(r, 300));
    out.unhandled = unhandled;
    return out;
})()
`;

test('the MAIN-world proxy is installed during purity runs', async () => {
    // Without this, every comparison below passes trivially if the proxy never loads.
    const treated = await withPage(true, undefined, (page) => page.evaluate(`CSSStyleSheet.prototype.insertRule.toString().includes('reportSheetChange')`));
    const clean = await withPage(false, undefined, (page) => page.evaluate(`CSSStyleSheet.prototype.insertRule.toString().includes('reportSheetChange')`));
    expect(clean, 'control page must not have the proxy').toBe(false);
    expect(treated, 'the flag is set but insertRule is not patched').toBe(true);
});

test('page-visible results of patched functions are identical with and without the extension', async () => {
    const treated = await withPage(true, undefined, (page) => page.evaluate(PROBE));
    const clean = await withPage(false, undefined, (page) => page.evaluate(PROBE));
    expect(treated).toEqual(clean);
});

// replace() on a non-constructed sheet rejects. The page does NOT handle it here, so the
// browser raises exactly one unhandledrejection for the promise the page holds. An extension
// reaction attached to that promise would mark it handled and suppress the event.
const UNHANDLED_PROBE = `
(async () => {
    const events = [];
    let held;
    window.addEventListener('unhandledrejection', (e) => events.push({
        reason: String(e.reason && e.reason.name),
        isHeldPromise: e.promise === held,
    }));
    const style = document.createElement('style');
    style.textContent = 'p{color:red}';
    document.head.appendChild(style);
    held = style.sheet.replace('x{}');
    await new Promise((r) => setTimeout(r, 500));
    return {isPromise: held instanceof Promise, events};
})()
`;

test('an unhandled replace() rejection raises the same unhandledrejection with and without the extension', async () => {
    const treated = await withPage(true, undefined, (page) => page.evaluate(UNHANDLED_PROBE));
    const clean = await withPage(false, undefined, (page) => page.evaluate(UNHANDLED_PROBE));
    expect(clean, 'control page must raise exactly one event for the held promise').toEqual({
        isPromise: true,
        events: [{reason: 'NotAllowedError', isHeldPromise: true}],
    });
    expect(treated).toEqual(clean);
});

test('the proxy never calls into a page-owned dark-mode plugin', async () => {
    const init = `
        window.__wpDeactivateCalls = 0;
        window.WPDarkMode = {deactivate() { window.__wpDeactivateCalls++; }};
        // document_start: <html> may not exist yet when init scripts run.
        const mark = () => document.documentElement && document.documentElement.setAttribute('data-wp-dark-mode-preset', '1');
        mark();
        if (!document.documentElement) {
            new MutationObserver((_, o) => { if (document.documentElement) { mark(); o.disconnect(); } }).observe(document, {childList: true});
        }
    `;
    // The engine strips the plugin's marker and re-strips it whenever it reappears, dispatching
    // an event each time. Re-adding it after the proxy is installed exercises that path.
    const calls = await withPage(true, init, async (page) => {
        await page.evaluate(`document.documentElement.classList.add('wp-dark-mode-active')`);
        await page.waitForTimeout(500);
        return page.evaluate('window.__wpDeactivateCalls');
    });
    expect(calls).toBe(0);
});
