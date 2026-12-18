import {readFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {test, expect, chromium} from '@playwright/test';
import type {Browser, Page} from '@playwright/test';
import {rollup} from 'rollup';
import ts from 'typescript';

// The unit tests run in jsdom, whose selector engine is not Chromium's (it does not resolve hex
// escapes such as `#\39 a`). These tests run the real generateSelector in real Chromium and ask
// the browser itself whether each selector resolves to the element that was picked.

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGES = join(HERE, '../fixtures/pages');
const ENTRY = resolve(HERE, '../../src/picker/selector.ts');

/** Bundle src/picker/selector.ts (and its one in-repo import) into one browser script. */
async function bundleSelector(): Promise<string> {
    const bundle = await rollup({
        input: ENTRY,
        onwarn: () => {},
        plugins: [{
            name: 'ts-transpile',
            resolveId(source, importer) {
                if (importer && source.startsWith('.')) {
                    return resolve(dirname(importer), `${source}.ts`);
                }
                return null;
            },
            transform(code, id) {
                if (!id.endsWith('.ts')) {
                    return null;
                }
                const out = ts.transpileModule(code, {
                    compilerOptions: {target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext},
                });
                return {code: out.outputText, map: null};
            },
        }],
    });
    const {output} = await bundle.generate({format: 'iife', name: 'selectorModule'});
    await bundle.close();
    return output[0].code;
}

let browser: Browser;
let page: Page;

test.beforeAll(async () => {
    browser = await chromium.launch({headless: true, channel: 'chromium'});
    page = await browser.newPage();
    await page.setContent('<!DOCTYPE html><html><body></body></html>');
    await page.addScriptTag({content: await bundleSelector()});
});

test.afterAll(async () => {
    await browser?.close();
});

interface Pick {
    strategy: string;
    selector: string;
    expectedMatches: number;
    count: number;
    sameElement: boolean;
}

/**
 * Load a fixture, pick every element in the body one at a time, and report what the browser says
 * about each selector.
 */
async function pickAll(file: string): Promise<Pick[]> {
    const html = readFileSync(join(PAGES, file), 'utf8');
    await page.setContent(html);
    await page.addScriptTag({content: await bundleSelector()});
    return page.evaluate(() => {
        const mod = (window as any).selectorModule;
        return Array.from(document.body.querySelectorAll('*')).map((el) => {
            const r = mod.generateSelector(el);
            const found = document.querySelectorAll(r.selector);
            return {
                strategy: r.strategy,
                selector: r.selector,
                expectedMatches: r.expectedMatches,
                count: found.length,
                sameElement: found.length === 1 && found[0] === el,
            };
        });
    });
}

for (const file of ['selectors-stable-ids.html', 'selectors-hash-ids.html', 'selectors-structural.html', 'selectors-drift.html', 'css-in-js.html']) {
    test(`${file}: every generated selector resolves to its element in Chromium`, async () => {
        const picks = await pickAll(file);
        expect(picks.length).toBeGreaterThan(3);
        for (const p of picks) {
            expect(p.sameElement, p.selector).toBe(true);
            expect(p.count, p.selector).toBe(p.expectedMatches);
        }
    });
}

test('stable ids and semantic attributes win on selectors-stable-ids.html', async () => {
    const picks = await pickAll('selectors-stable-ids.html');
    const bySelector = new Map(picks.map((p) => [p.selector, p.strategy]));
    expect(bySelector.get('#site-header')).toBe('id');
    expect(bySelector.get('[data-testid="results-panel"]')).toBe('attr');
    expect(bySelector.get('[role="navigation"]')).toBe('attr');
    expect(bySelector.get('[name="search-query"]')).toBe('attr');
});

test('hash ids are never used on selectors-hash-ids.html', async () => {
    const picks = await pickAll('selectors-hash-ids.html');
    for (const p of picks) {
        expect(p.selector).not.toMatch(/ember12847|a3f9c2e81b4d|90210|1234567/);
    }
    expect(picks.some((p) => p.selector === '#content')).toBe(true);
});

test('selectors-structural.html anchors at #app, not body', async () => {
    const picks = await pickAll('selectors-structural.html');
    const deep = picks.filter((p) => p.strategy === 'structural' && p.selector.startsWith('#app > '));
    // div, div, ul, 4 li, 4 span, em: the twelve descendants of #app.
    expect(deep).toHaveLength(12);
    expect(deep.some((p) => p.selector.includes('body'))).toBe(false);
});

test('hashed CSS-in-JS classes are never used on css-in-js.html', async () => {
    const picks = await pickAll('css-in-js.html');
    for (const p of picks) {
        expect(p.selector).not.toMatch(/css-|sc-bdVaJa|_1x2y3z|emotion-/);
    }
});

test('selectors-drift.html rows are told apart by position', async () => {
    const picks = await pickAll('selectors-drift.html');
    expect(picks.filter((p) => p.selector.startsWith('#list > div:nth-child('))).toHaveLength(2);
});

test('awkward ids and classes keep their strategy in Chromium and match the fallback escape', async () => {
    const ids = ['a:b', '9lives', '-1x', '-', 'café-日本', 'it\'s', 'say"hi"', 'a.b#c', 'x[y]', 'a\\b', 'a\u0001b', 'a b'];
    const classes = ['a:b', '2x', '-3', 'café', 'it\'s', 'w-1/2', 'a.b'];
    await page.setContent('<!DOCTYPE html><html><body></body></html>');
    await page.addScriptTag({content: await bundleSelector()});
    const result = await page.evaluate(({ids, classes}) => {
        const mod = (window as any).selectorModule;
        const rows: any[] = [];
        const run = (kind: string, value: string, prep: (el: HTMLElement) => void) => {
            document.body.innerHTML = '<div></div><div></div>';
            const el = document.body.children[1] as HTMLElement;
            prep(el);
            const r = mod.generateSelector(el);
            const found = document.querySelectorAll(r.selector);
            rows.push({
                kind, value, strategy: r.strategy, selector: r.selector,
                ok: found.length === 1 && found[0] === el,
                nativeEqualsFallback: CSS.escape(value) === mod.cssEscapeFallback(value),
            });
        };
        for (const id of ids) {
            run('id', id, (el) => {
                el.id = id;
            });
        }
        for (const c of classes) {
            run('class', c, (el) => el.setAttribute('class', c));
        }
        return rows;
    }, {ids, classes});
    for (const row of result) {
        expect(row.ok, `${row.kind} ${JSON.stringify(row.value)} -> ${row.selector}`).toBe(true);
        expect(row.nativeEqualsFallback, JSON.stringify(row.value)).toBe(true);
        // `a b` is not a valid id token for our purposes (whitespace); everything else keeps its strategy.
        expect(row.strategy, JSON.stringify(row.value)).toBe(row.value === 'a b' ? 'structural' : row.kind);
    }
});

test('generation does not touch the page', async () => {
    const html = readFileSync(join(PAGES, 'selectors-structural.html'), 'utf8');
    await page.setContent(html);
    await page.addScriptTag({content: await bundleSelector()});
    const result = await page.evaluate(() => {
        const mod = (window as any).selectorModule;
        const mutations: string[] = [];
        const observer = new MutationObserver((records) => {
            for (const r of records) {
                mutations.push(r.type);
            }
        });
        observer.observe(document, {subtree: true, childList: true, attributes: true, characterData: true});
        const before = document.documentElement.outerHTML;
        document.body.querySelectorAll('*').forEach((el) => mod.generateSelector(el));
        const records = observer.takeRecords();
        observer.disconnect();
        return {same: before === document.documentElement.outerHTML, mutations: mutations.length + records.length};
    });
    expect(result).toEqual({same: true, mutations: 0});
});
