/**
 * @jest-environment jsdom
 */
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import {
    CONFIDENCE,
    cssEscape,
    cssEscapeFallback,
    generateSelector,
    isStableClass,
    isStableId,
    structuralConfidence,
} from '../../../src/picker/selector';
import {validateRule} from '../../../src/rules/schema';

const PAGES = join(__dirname, '../../fixtures/pages');

function fixture(name: string): Document {
    const html = readFileSync(join(PAGES, name), 'utf8');
    return new DOMParser().parseFromString(html, 'text/html');
}

function page(body: string): Document {
    return new DOMParser().parseFromString(`<!DOCTYPE html><html><body>${body}</body></html>`, 'text/html');
}

/** Every pick must resolve to exactly the target, with the count it claims. */
function expectResolves(doc: Document, el: Element) {
    const result = generateSelector(el);
    const found = doc.querySelectorAll(result.selector);
    expect(found.length).toBe(result.expectedMatches);
    expect(found.length).toBe(1);
    expect(found[0]).toBe(el);
    return result;
}

describe('strategy 1: id', () => {
    const doc = fixture('selectors-stable-ids.html');

    test('a stable id wins', () => {
        const el = doc.getElementById('site-header')!;
        const r = expectResolves(doc, el);
        expect(r).toEqual({selector: '#site-header', strategy: 'id', confidence: CONFIDENCE.id, expectedMatches: 1});
    });

    test('rejects every hash-like id in selectors-hash-ids.html and keeps the stable one', () => {
        const hashes = fixture('selectors-hash-ids.html');
        for (const id of ['ember12847', 'a3f9c2e81b4d', 'react-select-90210-input', 'mui-1234567']) {
            expect(isStableId(id)).toBe(false);
            const r = expectResolves(hashes, hashes.getElementById(id)!);
            expect(r.selector).not.toContain(id);
        }
        expect(isStableId('content')).toBe(true);
        expect(expectResolves(hashes, hashes.getElementById('content')!).strategy).toBe('id');
    });

    test('rejects the other generated id shapes', () => {
        for (const id of ['ember5', ':r1:', 'radix-:r5:', '3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b', 'footer-2024', '', 'has space']) {
            expect(isStableId(id)).toBe(false);
        }
        for (const id of ['app', 'site-header', 'main_nav', 'item-3']) {
            expect(isStableId(id)).toBe(true);
        }
    });

    test('a duplicated id is not used', () => {
        const d = page('<p id="dup">a</p><p id="dup">b</p>');
        const second = d.querySelectorAll('p')[1];
        const r = expectResolves(d, second);
        expect(r.strategy).not.toBe('id');
    });
});

describe('strategy 2: semantic attributes', () => {
    const doc = fixture('selectors-stable-ids.html');

    test('data-testid', () => {
        const r = expectResolves(doc, doc.querySelector('[data-testid]')!);
        expect(r).toMatchObject({selector: '[data-testid="results-panel"]', strategy: 'attr', confidence: CONFIDENCE.attr});
    });

    test('role + aria-label: the first unique attribute is enough', () => {
        const r = expectResolves(doc, doc.querySelector('[role]')!);
        expect(r.strategy).toBe('attr');
        expect(r.selector).toBe('[role="navigation"]');
    });

    test('name', () => {
        const r = expectResolves(doc, doc.querySelector('input')!);
        expect(r).toMatchObject({selector: '[name="search-query"]', strategy: 'attr'});
    });

    test('an attribute shared with another element is combined with the tag, then with other attributes', () => {
        const d = page('<div role="row"></div><section role="row"></section><div role="row"></div>');
        expect(expectResolves(d, d.querySelector('section')!).selector).toBe('section[role="row"]');
        const e = page('<div role="row" name="a"></div><div role="row" name="b"></div><div role="cell" name="a"></div>');
        const r = expectResolves(e, e.querySelectorAll('div')[0]);
        expect(r).toMatchObject({selector: '[role="row"][name="a"]', strategy: 'attr'});
    });

    test('a generated-looking attribute value is skipped', () => {
        const d = page('<div data-testid="a3f9c2e81b4d"></div><div data-testid="x"></div>');
        const r = expectResolves(d, d.querySelector('div')!);
        expect(r.strategy).toBe('structural');
    });

    test('values with quotes, backslashes and newlines are escaped', () => {
        const d = page('<button></button><button></button>');
        const el = d.querySelectorAll('button')[1];
        el.setAttribute('aria-label', 'Say "hi"\\ now\nok');
        const r = expectResolves(d, el);
        expect(r.strategy).toBe('attr');
        expect(r.selector).toBe('[aria-label="Say \\"hi\\"\\\\ now\\A ok"]');
    });

    test('an empty attribute value is ignored', () => {
        const d = page('<div role=""></div><div></div>');
        expect(expectResolves(d, d.querySelector('div')!).strategy).toBe('structural');
    });
});

describe('strategy 3: classes', () => {
    test('rejects every hashed class in css-in-js.html', () => {
        const html = readFileSync(join(PAGES, 'css-in-js.html'), 'utf8');
        const listed = /const hashes = \[([^\]]+)\]/.exec(html)![1].match(/'([^']+)'/g)!.map((s) => s.slice(1, -1));
        expect(listed).toEqual(['css-1a2b3c', 'sc-bdVaJa', '_1x2y3z', 'css-9f8e7d', 'emotion-4k2j1h']);
        for (const h of [...listed, 'css-late99']) {
            expect(isStableClass(h)).toBe(false);
        }
    });

    test('rejects other CSS-in-JS and CSS-modules shapes, keeps ordinary names', () => {
        for (const c of ['css-1a2b3c-Button', 'Button_primary__3xK9d', 'card__title___1a2b3', 'jsx-123', 'svelte-1abc2d', 'item-v2-482913', 'active', 'is-open']) {
            expect(isStableClass(c)).toBe(false);
        }
        for (const c of ['item', 'card', 'card__title', 'btn-primary', 'nav-link', 'w-1/2']) {
            expect(isStableClass(c)).toBe(true);
        }
    });

    test('a hashed class is never emitted; the element falls through to structural', () => {
        const d = page('<div id="out"><div class="css-1a2b3c"></div><div class="sc-bdVaJa"></div></div>');
        const r = expectResolves(d, d.querySelector('.css-1a2b3c')!);
        expect(r.selector).not.toContain('css-');
        expect(r.strategy).toBe('structural');
        expect(r.selector).toBe('#out > div:nth-child(1)');
    });

    test('a unique stable class wins; hashed classes beside it are ignored', () => {
        const d = page('<div class="css-1a2b3c card"></div><div class="css-9f8e7d"></div>');
        const r = expectResolves(d, d.querySelector('.card')!);
        expect(r).toMatchObject({selector: '.card', strategy: 'class', confidence: CONFIDENCE.class});
    });

    test('a class shared by siblings is made unique with the tag or another class', () => {
        const d = page('<p class="x"></p><div class="x"></div><div class="x y"></div>');
        expect(expectResolves(d, d.querySelector('p')!).selector).toBe('p.x');
        const withY = expectResolves(d, d.querySelector('.y')!);
        expect(withY).toMatchObject({selector: '.y', strategy: 'class'});
    });

    test('a class combination can be unique where no single class is', () => {
        const d = page('<div class="a b"></div><div class="a c"></div><div class="b c"></div><div class="a b c"></div>');
        const r = expectResolves(d, d.querySelectorAll('div')[3]);
        expect(r).toMatchObject({selector: '.a.b.c', strategy: 'class'});
    });
});

describe('strategy 4: structural', () => {
    const doc = fixture('selectors-structural.html');

    test('anchors at the nearest uniquely addressable ancestor, not at body', () => {
        const el = doc.querySelectorAll('li')[2].querySelector('em')!;
        const r = expectResolves(doc, el);
        expect(r.strategy).toBe('structural');
        expect(r.selector).toBe('#app > div:nth-child(1) > div:nth-child(1) > ul:nth-child(1) > li:nth-child(3) > span:nth-child(1) > em:nth-child(1)');
        expect(r.selector).not.toContain('body');
    });

    test('the anchor can be any of strategies 1-3', () => {
        const d = page('<main data-testid="m"><div><b></b><b></b></div></main>');
        const r = expectResolves(d, d.querySelectorAll('b')[1]);
        expect(r.selector).toBe('[data-testid="m"] > div:nth-child(1) > b:nth-child(2)');
    });

    test('with no anchor it starts at :root', () => {
        const d = page('<div><p></p><p></p></div>');
        const r = expectResolves(d, d.querySelectorAll('p')[1]);
        expect(r.selector).toBe(':root > body:nth-child(2) > div:nth-child(1) > p:nth-child(2)');
    });

    test('rows that differ only by position are told apart (selectors-drift.html)', () => {
        const d = fixture('selectors-drift.html');
        const rows = d.querySelectorAll('.item');
        const a = expectResolves(d, rows[0]);
        const b = expectResolves(d, rows[1]);
        expect(a.strategy).toBe('structural');
        expect(a.selector).toBe('#list > div:nth-child(1)');
        expect(b.selector).toBe('#list > div:nth-child(2)');
    });

    test('the root element and the body', () => {
        const d = page('<p></p>');
        expect(generateSelector(d.documentElement).selector).toBe(':root');
        expectResolves(d, d.body);
    });

    test('confidence falls with depth and stays below the class score', () => {
        const scores = [0, 1, 2, 3, 5, 8, 20].map(structuralConfidence);
        for (let i = 1; i < scores.length; i++) {
            expect(scores[i]).toBeLessThanOrEqual(scores[i - 1]);
        }
        expect(scores[0]).toBeLessThan(CONFIDENCE.class);
        expect(scores[scores.length - 1]).toBeGreaterThan(0);
    });
});

describe('uniqueness is verified', () => {
    test('duplicates of the preferred candidate fall through to a later one', () => {
        const d = page('<div data-testid="t" class="k"></div><div data-testid="t"></div>');
        const r = expectResolves(d, d.querySelector('.k')!);
        expect(r.selector).toBe('.k');
        expect(r.strategy).toBe('class');
    });

    test('strategy order and confidence are monotone across a mixed page', () => {
        const d = page('<div id="a"></div><div data-testid="b"></div><div class="c"></div><div></div><div></div>');
        const els = d.querySelectorAll('div');
        const picks = [0, 1, 2, 4].map((i) => expectResolves(d, els[i]));
        expect(picks.map((p) => p.strategy)).toEqual(['id', 'attr', 'class', 'structural']);
        for (let i = 1; i < picks.length; i++) {
            expect(picks[i].confidence).toBeLessThan(picks[i - 1].confidence);
        }
    });

    test('every element of every selector fixture resolves to itself', () => {
        for (const name of ['selectors-stable-ids.html', 'selectors-hash-ids.html', 'selectors-structural.html', 'selectors-drift.html', 'css-in-js.html']) {
            const d = fixture(name);
            for (const el of Array.from(d.body.querySelectorAll('*'))) {
                expectResolves(d, el);
            }
        }
    });

    test('an element outside the root is rejected', () => {
        const d = page('<p></p>');
        const other = page('<p></p>');
        expect(() => generateSelector(other.querySelector('p')!, d)).toThrow(/not inside/);
    });

    test('results are accepted by the rule schema', () => {
        const d = fixture('selectors-structural.html');
        const r = generateSelector(d.querySelector('em')!);
        const rule = {
            version: 1,
            id: '3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b',
            scope: {kind: 'origin', value: 'https://example.com'},
            selector: r.selector,
            selectorMeta: {confidence: r.confidence, strategy: r.strategy, expectedMatches: r.expectedMatches},
            treatment: 'invert',
            enabled: true,
            createdAt: 1700000000000,
            source: 'user',
        };
        expect(validateRule(rule).ok).toBe(true);
    });
});

describe('escaping', () => {
    // jsdom's selector engine (nwsapi) does not resolve hex escapes such as `#\\39 a`: it returns
    // zero matches instead of the element. generateSelector verifies by evaluation, so in jsdom it
    // rejects those candidates and falls through. The real-browser spec asserts the `id`/`class`
    // strategy for the same inputs.
    const portable = ['a:b', 'caf\u00e9-\u65e5\u672c', 'it\'s', 'say"hi"', 'a.b#c', 'x[y]', 'a\\b', 'a/b', '-'];
    const hexEscaped = ['9lives', '-1x', 'a\u0001b'];

    test.each(portable)('id %j is escaped and resolves as an id', (id) => {
        const d = page('<div></div><div></div>');
        const el = d.querySelectorAll('div')[1];
        el.id = id;
        const r = expectResolves(d, el);
        expect(r).toMatchObject({selector: `#${cssEscapeFallback(id)}`, strategy: 'id'});
    });

    test.each(['a:b', 'caf\u00e9', 'it\'s', 'w-1/2', 'a.b', '\u65e5\u672c'])('class %j is escaped and resolves as a class', (cls) => {
        const d = page('<div></div><div></div>');
        const el = d.querySelectorAll('div')[1];
        el.setAttribute('class', cls);
        const r = expectResolves(d, el);
        expect(r).toMatchObject({selector: `.${cssEscapeFallback(cls)}`, strategy: 'class'});
    });

    test.each(hexEscaped)('id %j resolves to the element whichever strategy the engine can verify', (id) => {
        const d = page('<div></div><div></div>');
        const el = d.querySelectorAll('div')[1];
        el.id = id;
        expectResolves(d, el);
        expect(cssEscapeFallback(id)).toMatch(/\\[0-9a-f]+ /);
    });

    test('the fallback follows the CSSOM serialization rules', () => {
        expect(cssEscapeFallback('a:b')).toBe('a\\:b');
        expect(cssEscapeFallback('9a')).toBe('\\39 a');
        expect(cssEscapeFallback('-9')).toBe('-\\39 ');
        expect(cssEscapeFallback('-')).toBe('\\-');
        expect(cssEscapeFallback('a\u0000b')).toBe('a�b');
        expect(cssEscapeFallback('é日')).toBe('é日');
        expect(cssEscapeFallback('a"b\'c')).toBe('a\\"b\\\'c');
    });

    test('cssEscape uses the fallback where CSS.escape does not exist (jsdom)', () => {
        expect(typeof (globalThis as any).CSS === 'undefined' || typeof CSS.escape !== 'function').toBe(true);
        expect(cssEscape('a:b')).toBe('a\\:b');
    });

    test('a custom element tag is used as written', () => {
        const d = page('<x-foo role="a"></x-foo><x-foo role="a"></x-foo><x-bar role="a"></x-bar>');
        expect(expectResolves(d, d.querySelector('x-bar')!).selector).toBe('x-bar[role="a"]');
    });
});

describe('shadow roots', () => {
    test('selectors are generated and verified against the shadow root', () => {
        const d = page('<div id="host"></div>');
        const shadow = d.getElementById('host')!.attachShadow({mode: 'open'});
        shadow.innerHTML = '<div><span class="label">a</span><span>b</span></div>';
        const spans = shadow.querySelectorAll('span');
        expect(generateSelector(spans[0])).toMatchObject({selector: '.label', strategy: 'class'});
        const second = generateSelector(spans[1]);
        expect(second.strategy).toBe('structural');
        expect(shadow.querySelectorAll(second.selector)).toHaveLength(second.expectedMatches);
        expect(shadow.querySelector(second.selector)).toBe(spans[1]);
        expect(d.querySelector(second.selector)).toBeNull();
    });
});

describe('read-only', () => {
    test('generation does not change the document', () => {
        const d = fixture('selectors-structural.html');
        const before = d.documentElement.outerHTML;
        for (const el of Array.from(d.body.querySelectorAll('*'))) {
            generateSelector(el);
        }
        expect(d.documentElement.outerHTML).toBe(before);
    });
});
