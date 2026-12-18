import {test, expect, chromium} from '@playwright/test';
import type {Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

// `splitRules` (src/purity/base-split.ts) walks the CSSOM, so it is exercised in a real Chromium
// page rather than a DOM emulation. The module has no imports; it is transpiled and evaluated as is.

const source = readFileSync(new URL('../../src/purity/base-split.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022}}).outputText
    .replace(/^export /gm, '');

async function split(page: Page, css: string): Promise<{normal: string; important: string}> {
    return page.evaluate(([code, text]) => {
        const run = new Function('css', `${code}; const s = new CSSStyleSheet(); s.replaceSync(css); return splitRules(s.cssRules);`);
        return run(text);
    }, [js, css] as const);
}

test('a plain rule with an important declaration is split by importance', async () => {
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage();
        const out = await split(page, 'a { color: red; background-color: blue !important; }');
        expect(out.normal).toContain('color: red');
        expect(out.normal).not.toContain('background-color');
        expect(out.important).toContain('background-color: blue !important');
        expect(out.important).not.toContain('color: red');
    } finally {
        await browser.close();
    }
});

test('a shorthand containing var() is kept whole, never rebuilt from empty longhands', async () => {
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage();
        const out = await split(page, 'p { margin: var(--m) !important; color: red; }');
        expect(out.normal, 'kept whole in the layered half').toContain('margin: var(--m) !important');
        expect(out.normal).toContain('color: red');
        expect(out.important).toBe('');
        expect(`${out.normal}${out.important}`).not.toMatch(/margin-top: ?(!important|;)/);
    } finally {
        await browser.close();
    }
});

test('@container rules are kept whole in the layered half', async () => {
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage();
        const out = await split(page, '@container (min-width: 1px) { p { color: red !important; } }');
        expect(out.normal).toContain('@container');
        expect(out.normal).toContain('!important');
        expect(out.important).toBe('');
    } finally {
        await browser.close();
    }
});
