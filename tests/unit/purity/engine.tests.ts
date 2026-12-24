import {
    attributeRegistrations,
    deferredWork,
    normalizeBgcolorAttr,
    normalizeColorAttr,
    InlineStyleEngine,
} from '../../../src/purity/inline/engine';
import type {ElementFacts, InlineThemer} from '../../../src/purity/inline/engine';
import {createTableExpander} from '../../../src/purity/inline/expand';

// The decision layer of the inline engine, tested without a DOM on purpose.
//
// This repo has no jsdom, and adding one to fake SVGTextElement / SVGLineElement would be the
// exact failure this module has already paid for four times: a stub friendlier than the thing
// it replaces, so the test passes on code the browser rejects. So the DOM read is one function
// (`readElementFacts`) asserted against real Chromium in tests/purity, and everything that
// DECIDES anything is pure and asserted here.
//
// What lives here is the tier-2 spec table. Getting it wrong is invisible: `themeAs` and
// `emitAs` swapped still produces a rule that parses and applies — it just paints the wrong
// property, or nothing at all (ADR 0005 D3).

const plain: ElementFacts = {
    style: null,
    bgcolor: null,
    color: null,
    stopColor: null,
    fill: null,
    stroke: null,
    isSVG: false,
    isSVGText: false,
    isSVGLine: false,
    isSVGRoot: false,
    isMaskIconLink: false,
    className: null,
    parentClassName: null,
};

const facts = (over: Partial<ElementFacts>): ElementFacts => ({...plain, ...over});

/** The registration for one attribute slot, identified the way the emitter identifies it. */
function slot(list: ReturnType<typeof attributeRegistrations>, attrName: string, emitAs: string) {
    return list.find((r) => r.attrName === attrName && r.spec.emitAs === emitAs);
}

describe('attributeRegistrations', () => {
    it('registers every slot on every pass, so a removed attribute releases its rule', () => {
        // The failure this guards: registering only the attributes that are PRESENT leaves the
        // rule for an attribute the page just deleted holding a reference forever, and the
        // element keeps being themed from a value it no longer has.
        const none = attributeRegistrations(facts({isSVG: true}));
        expect(none.every((r) => r.attrValue === null)).toBe(true);
        expect(none.map((r) => r.attrName)).toEqual(
            expect.arrayContaining(['bgcolor', 'color', 'stop-color', 'fill', 'stroke']),
        );
    });

    describe('themeAs vs emitAs (ADR 0005 D3)', () => {
        it('themes stop-color as a background but emits stop-color', () => {
            // Emitting `background-color` onto an SVG gradient stop paints nothing at all.
            const r = slot(attributeRegistrations(facts({isSVG: true, stopColor: '#fff'})), 'stop-color', 'stop-color');
            expect(r!.attrValue).toBe('#fff');
            expect(r!.spec.themeAs).toBe('background-color');
            expect(r!.spec.emitAs).toBe('stop-color');
        });

        it('themes stroke as a border on line/text and as foreground elsewhere', () => {
            const onLine = attributeRegistrations(facts({isSVG: true, isSVGLine: true, stroke: '#333'}));
            const onRect = attributeRegistrations(facts({isSVG: true, stroke: '#333'}));

            const linear = onLine.filter((r) => r.attrName === 'stroke' && r.attrValue !== null);
            expect(linear).toHaveLength(1);
            expect(linear[0].spec.themeAs).toBe('border-color');
            expect(linear[0].spec.emitAs).toBe('stroke');
            expect(linear[0].spec.tags).toEqual(['line', 'text']);

            const other = onRect.filter((r) => r.attrName === 'stroke' && r.attrValue !== null);
            expect(other).toHaveLength(1);
            expect(other[0].spec.themeAs).toBe('color');
            expect(other[0].spec.emitAs).toBe('stroke');
            expect(other[0].spec.qualifier).toBe(':not(line):not(text)');
        });

        it('registers both stroke shapes every pass so the unused one is released', () => {
            // Both shapes must appear even when only one carries a value, or an element that
            // changes type — or was registered under the other shape first — keeps a stale rule.
            const onLine = attributeRegistrations(facts({isSVG: true, isSVGLine: true, stroke: '#333'}));
            const strokes = onLine.filter((r) => r.attrName === 'stroke');
            expect(strokes).toHaveLength(2);
            expect(strokes.filter((r) => r.attrValue === null)).toHaveLength(1);
        });
    });

    describe('SVG fill (ADR 0005 D4)', () => {
        it('keys fill only on <text>, whose modifier is unconditional', () => {
            const onText = slot(attributeRegistrations(facts({isSVG: true, isSVGText: true, fill: '#fff'})), 'fill', 'fill');
            expect(onText!.attrValue).toBe('#fff');
            expect(onText!.spec.themeAs).toBe('color');
            expect(onText!.spec.tags).toEqual(['text']);
        });

        it('does NOT key fill on a shape, whose modifier depends on measured geometry', () => {
            // `<rect fill="#fff">` and `<text fill="#fff">` would need one selector to give two
            // different answers. Guessing is silent mis-theming, which is worse than deferring.
            const onRect = slot(attributeRegistrations(facts({isSVG: true, fill: '#fff'})), 'fill', 'fill');
            expect(onRect!.attrValue).toBeNull();
        });

        it('skips none and currentColor, which are not colours to modify', () => {
            for (const fill of ['none', 'currentColor']) {
                const r = slot(attributeRegistrations(facts({isSVG: true, isSVGText: true, fill})), 'fill', 'fill');
                expect(r!.attrValue).toBeNull();
            }
        });
    });

    describe('legacy value normalisation', () => {
        it('themes from the repaired value but keys off the raw attribute', () => {
            // `<td bgcolor="fff">` renders white. Theming from `fff` parses as nothing; keying
            // off `#fff` matches nothing. Both values are needed, separately.
            const r = slot(attributeRegistrations(facts({bgcolor: 'fff'})), 'bgcolor', 'background-color');
            expect(r!.attrValue).toBe('fff');
            expect(r!.spec.themeValue).toBe('#fff');
        });

        it('leaves a value that is already a colour alone', () => {
            const r = slot(attributeRegistrations(facts({bgcolor: 'red'})), 'bgcolor', 'background-color');
            expect(r!.spec.themeValue).toBe('red');
        });
    });

    it('leaves <link rel="mask-icon"> alone, as upstream does', () => {
        const r = slot(attributeRegistrations(facts({color: '#000', isMaskIconLink: true})), 'color', 'color');
        expect(r!.attrValue).toBeNull();
    });

    it('does not register SVG-only attributes on an HTML element', () => {
        // `<div fill="x">` is not SVG fill; emitting a rule for it would theme a property the
        // element does not have.
        const html = attributeRegistrations(facts({fill: '#fff', stroke: '#333', stopColor: '#fff'}));
        expect(html.map((r) => r.attrName)).toEqual(['bgcolor', 'color']);
    });
});

describe('normalizeBgcolorAttr / normalizeColorAttr', () => {
    it('restores the # on bare three- and six-digit hex', () => {
        expect(normalizeBgcolorAttr('fff')).toBe('#fff');
        expect(normalizeBgcolorAttr('FFFFFF')).toBe('#FFFFFF');
        expect(normalizeColorAttr('abc')).toBe('#abc');
    });

    it('mirrors upstream four-digit handling for color only', () => {
        // color="abcd" -> #abcd00. Odd, and upstream's; bgcolor does not do it, and inventing
        // symmetry here would change what the page renders.
        expect(normalizeColorAttr('abcd')).toBe('#abcd00');
        expect(normalizeColorAttr('#abcd')).toBe('#abcd00');
        expect(normalizeBgcolorAttr('abcd')).toBe('abcd');
    });

    it('leaves named colours and functional values untouched', () => {
        expect(normalizeColorAttr('red')).toBe('red');
        expect(normalizeBgcolorAttr('rgb(1,2,3)')).toBe('rgb(1,2,3)');
    });
});

describe('deferredWork', () => {
    it('counts a shape fill, so the SVG gap is visible rather than assumed', () => {
        expect(deferredWork(facts({isSVG: true, fill: '#fff'})).svgFill).toBe(1);
        expect(deferredWork(facts({isSVG: true, isSVGText: true, fill: '#fff'})).svgFill).toBe(0);
        expect(deferredWork(facts({isSVG: true, fill: 'none'})).svgFill).toBe(0);
    });

    it('counts an <svg> upstream would have inverted as an image', () => {
        // Upstream's own gate: `logo` in the class of the svg or its parent. Anything else was
        // never inverted, so counting it would overstate what we dropped.
        expect(deferredWork(facts({isSVG: true, isSVGRoot: true, className: 'site-logo'})).svgInvert).toBe(1);
        expect(deferredWork(facts({isSVG: true, isSVGRoot: true, parentClassName: 'logo-wrap'})).svgInvert).toBe(1);
        expect(deferredWork(facts({isSVG: true, isSVGRoot: true, className: 'chart'})).svgInvert).toBe(0);
        expect(deferredWork(facts({isSVG: true, className: 'logo'})).svgInvert).toBe(0);
    });

    it('counts nothing for a plain HTML element', () => {
        expect(deferredWork(facts({style: 'color:#333'}))).toEqual({svgFill: 0, svgInvert: 0});
    });
});

// ---------------------------------------------------------------------------------------------
// The engine lifecycle, driven through `registerFacts` so it needs no DOM.
// ---------------------------------------------------------------------------------------------

const themeIt: InlineThemer = (property, value) => {
    // At least as strict as the real engine: it themes only names containing `color`, plus
    // fill/stroke/background-image. A stub more permissive than the thing it replaces is how
    // the shorthand defect reached merge (ADR 0005 D1).
    const themable = property.includes('color') || ['fill', 'stroke', 'background-image'].includes(property);
    return themable ? `themed(${value})` : null;
};

const expandIt = createTableExpander({
    'color': [{property: 'color', value: '#333'}],
    'background': [{property: 'background-color', value: 'rgb(255, 255, 255)'}],
});

const acceptAll = () => true;

function makeEngine(themer: InlineThemer = themeIt) {
    return new InlineStyleEngine({themer, expand: expandIt, isValidSelector: acceptAll});
}

describe('InlineStyleEngine', () => {
    it('emits a rule for a style attribute without touching the element', () => {
        const e = makeEngine();
        e.registerFacts({}, facts({style: 'color:#333'}));
        expect(e.buildCSS()).toContain('[style="color:#333"]');
        expect(e.buildCSS()).toContain('themed(#333)');
    });

    describe('the ignoreInlineStyle qualifier reaches the emitted rules', () => {
        // The half that `ignore-browser.spec.ts` cannot see. That spec proves a `:not()` built
        // from the catalog's selectors excludes the right elements; this proves the engine
        // actually puts it on the rules. Between them the chain is covered: catalog ->
        // `overrideInlineStyle`'s parameter -> here -> the selector.
        it('appends the exclusion to every rule', () => {
            const e = makeEngine();
            e.setIgnoreSelectors(['.entry-content *', '#panel > .row']);
            e.registerFacts({}, facts({style: 'color:#333'}));
            e.registerFacts({}, facts({bgcolor: '#fff'}));
            const lines = e.buildCSS().split('\n');
            expect(lines).toHaveLength(2);
            for (const line of lines) {
                expect(line).toContain(':not(.entry-content *, #panel > .row) {');
            }
        });

        it('emits no rule at all when the site ignores everything', () => {
            // `*` cannot be expressed as an exclusion — `:not(*)` would make every rule match
            // nothing, which is right in effect but pointless to emit.
            const e = makeEngine();
            e.setIgnoreSelectors(['*']);
            e.registerFacts({}, facts({style: 'color:#333'}));
            expect(e.buildCSS()).toBe('');
        });

        it('drops a selector the parser rejects instead of poisoning the rule', () => {
            // A `:not()` list is all-or-nothing, so one bad selector from the synced catalog
            // would invalidate our THEMING, not the exclusion.
            const e = new InlineStyleEngine({
                themer: themeIt,
                expand: expandIt,
                isValidSelector: (sel) => !sel.includes('((broken'),
            });
            e.setIgnoreSelectors(['.good *', '((broken']);
            e.registerFacts({}, facts({style: 'color:#333'}));
            expect(e.buildCSS()).toContain(':not(.good *)');
            expect(e.buildCSS()).not.toContain('broken');
        });
    });

    describe('sheets', () => {
        it('fills a sheet on attach and keeps it in sync on commit', () => {
            const e = makeEngine();
            const sheet = {textContent: 'stale'} as HTMLStyleElement;
            e.attachSheet(sheet);
            expect(sheet.textContent).toBe('');

            e.registerFacts({}, facts({style: 'color:#333'}));
            expect(e.commit()).toBe(true);
            expect(sheet.textContent).toContain('[style="color:#333"]');
        });

        it('reports a commit with nothing to do, so callers can tell it apart', () => {
            const e = makeEngine();
            e.registerFacts({}, facts({style: 'color:#333'}));
            expect(e.commit()).toBe(true);
            expect(e.commit()).toBe(false);
        });

        it('gives a sheet attached later the rules that already exist', () => {
            // A shadow root discovered mid-page must not start empty: an attribute selector in
            // the document sheet does not reach into it.
            const e = makeEngine();
            e.registerFacts({}, facts({style: 'color:#333'}));
            const late = {textContent: ''} as HTMLStyleElement;
            e.attachSheet(late);
            expect(late.textContent).toContain('[style="color:#333"]');
        });
    });

    describe('resetRules (structural theme change, #86)', () => {
        // The themer reads the current theme from outside the engine, as the real one does.
        let mode = 'dark';
        const modal: InlineThemer = (property, value) => (themeIt(property, value) === null ? null : `${mode}(${value})`);

        it('re-themes an unchanged element after a reset, where a plain re-register does not', () => {
            mode = 'dark';
            const e = makeEngine(modal);
            const el = {};
            e.registerFacts(el, facts({style: 'color:#333'}));
            expect(e.buildCSS()).toContain('dark(#333)');

            mode = 'light';
            // Unchanged attributes short-circuit: the rule keeps the old mode's value.
            e.registerFacts(el, facts({style: 'color:#333'}));
            expect(e.buildCSS()).toContain('dark(#333)');

            e.resetRules();
            e.registerFacts(el, facts({style: 'color:#333'}));
            expect(e.buildCSS()).toContain('light(#333)');
            expect(e.buildCSS()).not.toContain('dark(#333)');
        });

        it('keeps the attached sheets, and the next commit writes the new rules into them', () => {
            mode = 'dark';
            const e = makeEngine(modal);
            const sheet = {textContent: ''} as HTMLStyleElement;
            e.attachSheet(sheet);
            const el = {};
            e.registerFacts(el, facts({style: 'color:#333'}));
            e.commit();
            expect(sheet.textContent).toContain('dark(#333)');

            mode = 'light';
            e.resetRules();
            e.registerFacts(el, facts({style: 'color:#333'}));
            expect(e.commit()).toBe(true);
            expect(sheet.textContent).toContain('light(#333)');
            expect(sheet.textContent).not.toContain('dark(#333)');
        });

        it('drops the rule of an element that is not registered again', () => {
            mode = 'dark';
            const e = makeEngine(modal);
            const gone = {};
            e.registerFacts(gone, facts({style: 'color:#333'}));
            e.resetRules();
            expect(e.buildCSS()).toBe('');
            // Releasing an element registered before the reset must not touch newer rules.
            const kept = {};
            e.registerFacts(kept, facts({style: 'color:#333'}));
            e.release(gone);
            expect(e.buildCSS()).toContain('dark(#333)');
        });
    });

    describe('deferred work is counted, not silently dropped', () => {
        it('counts a shape fill and an svg logo', () => {
            const e = makeEngine();
            e.registerFacts({}, facts({isSVG: true, fill: '#fff'}));
            e.registerFacts({}, facts({isSVG: true, isSVGRoot: true, className: 'logo'}));
            expect(e.stats().deferred.svgFill).toBe(1);
            expect(e.stats().deferred.svgInvert).toBe(1);
        });

        it('counts an element once however often it is re-visited (#87)', () => {
            // The discovery pass re-visits every element on each render. A running total would
            // read as "this page has N un-themed shape fills" for an N that only grows.
            const e = makeEngine();
            const shape = {};
            for (let i = 0; i < 5; i++) {
                e.registerFacts(shape, facts({isSVG: true, fill: '#fff'}));
            }
            e.registerFacts({}, facts({isSVG: true, fill: '#000'}));
            expect(e.stats().deferred.svgFill).toBe(2);
        });

        it('stops counting an element that no longer needs the work, or is released', () => {
            const e = makeEngine();
            const shape = {};
            const logo = {};
            e.registerFacts(shape, facts({isSVG: true, fill: '#fff'}));
            e.registerFacts(logo, facts({isSVG: true, isSVGRoot: true, className: 'logo'}));
            e.registerFacts(shape, facts({isSVG: true, fill: 'none'}));
            expect(e.stats().deferred.svgFill).toBe(0);
            e.release(logo);
            expect(e.stats().deferred.svgInvert).toBe(0);
            // Releasing twice, or releasing an element never registered, does not go negative.
            e.release(logo);
            e.release({});
            expect(e.stats().deferred).toMatchObject({svgFill: 0, svgInvert: 0});
        });

        it('forgets every element on resetRules, and counts them again when re-registered', () => {
            const e = makeEngine();
            const shape = {};
            e.registerFacts(shape, facts({isSVG: true, fill: '#fff'}));
            e.resetRules();
            expect(e.stats().deferred.svgFill).toBe(0);
            // A release from before the reset must not subtract from the new count.
            e.release(shape);
            e.registerFacts(shape, facts({isSVG: true, fill: '#fff'}));
            expect(e.stats().deferred.svgFill).toBe(1);
        });

        it('stops counting an element when the site ignores everything', () => {
            const e = makeEngine();
            const shape = {};
            e.registerFacts(shape, facts({isSVG: true, fill: '#fff'}));
            e.setIgnoreSelectors(['*']);
            e.registerFacts(shape, facts({isSVG: true, fill: '#fff'}));
            expect(e.stats().deferred.svgFill).toBe(0);
        });

        it('counts a url() background WITHOUT asking the themer for it', () => {
            // Asking starts a real image load and analysis whose result is discarded — wasted
            // work, and a request the page never made.
            const asked: string[] = [];
            const e = makeEngine((property, value) => {
                asked.push(property);
                return themeIt(property, value) as string | null;
            });
            e.registerFacts({}, facts({style: 'background-image:url(a.png)'}));
            expect(e.stats().deferred.asyncImage).toBe(1);
            expect(asked).not.toContain('background-image');
        });
    });

    it('releases an element that moves into an ignored region', () => {
        // `register()` decides this from `element.matches`, so the DOM-free path cannot reach
        // it — but `release` is what it calls, and a leak here means the rule outlives the
        // element that needed it.
        const e = makeEngine();
        const token = {};
        e.registerFacts(token, facts({style: 'color:#333'}));
        expect(e.buildCSS()).not.toBe('');
        e.release(token);
        expect(e.buildCSS()).toBe('');
    });
});

describe('an invalid ignore selector cannot abort the theming pass', () => {
    // `matchesIgnored` calls `element.matches()`, and `matches()` THROWS SyntaxError on an
    // invalid selector. That exception propagates out through `overrideInlineStyle` and aborts
    // the whole discovery pass, so one typo in the synced catalog leaves the ENTIRE page
    // unthemed — the exact failure the qualifier's validation exists to prevent, defeated by a
    // sibling code path holding a second, unvalidated copy of the list.
    const rejectBroken = (sel: string) => !sel.includes('((broken');

    it('keeps only the selectors the parser accepted', () => {
        const e = new InlineStyleEngine({
            themer: themeIt, expand: expandIt, isValidSelector: rejectBroken,
        });
        e.setIgnoreSelectors(['.good *', '((broken', '  ', '.also-good']);
        e.registerFacts({}, facts({style: 'color:#333'}));
        expect(e.buildCSS()).toContain(':not(.good *, .also-good)');
    });

    it('emits no qualifier when every selector was rejected', () => {
        const e = new InlineStyleEngine({
            themer: themeIt, expand: expandIt, isValidSelector: rejectBroken,
        });
        e.setIgnoreSelectors(['((broken']);
        e.registerFacts({}, facts({style: 'color:#333'}));
        const css = e.buildCSS();
        expect(css).toContain('[style="color:#333"] {');
        expect(css).not.toContain(':not(');
    });

    it('never hands an unvalidated selector to element.matches()', () => {
        // The direct assertion: whatever `register()` tests against must have passed the
        // validator first. A fake element records every selector it is asked about.
        const asked: string[] = [];
        // Returns true for the valid selector, so `register()` takes its early-return path and
        // never reaches `readElementFacts` — which needs a real DOM. The selector list is the
        // thing under test here, not the element read.
        const fake = {
            matches(sel: string) {
                asked.push(sel);
                if (sel.includes('((broken')) {
                    throw new SyntaxError(`'${sel}' is not a valid selector`);
                }
                return true;
            },
        } as unknown as Element;

        const e = new InlineStyleEngine({
            themer: themeIt, expand: expandIt, isValidSelector: rejectBroken,
        });
        e.setIgnoreSelectors(['.good *', '((broken']);
        // Would throw if the raw list were used. The assertion is that it does not.
        expect(() => e.register(fake)).not.toThrow();
        expect(asked).toEqual(['.good *']);
    });
});

describe('eviction (#68, ADR 0012)', () => {
    it('tracks which elements are registered, so discovery can tell a new one from a known one', () => {
        const e = makeEngine();
        const token = {};
        expect(e.has(token)).toBe(false);
        e.registerFacts(token, facts({style: 'color:#333'}));
        expect(e.has(token)).toBe(true);
        expect(e.stats().elements).toBe(1);
        e.release(token);
        expect(e.has(token)).toBe(false);
        expect(e.stats().elements).toBe(0);
    });

    it('holds strongly only the elements that hold something, so a removal it no longer matches cannot pin one', () => {
        // The tree observer finds removed elements by INLINE_STYLE_SELECTOR. An element whose
        // last themable attribute was removed no longer matches it, so if the engine still
        // held it, its removal would never be noticed.
        const e = makeEngine();
        const token = {};
        e.registerFacts(token, facts({style: 'top:4px'}));
        expect(e.stats().elements).toBe(0);
        e.registerFacts(token, facts({style: 'color:#333'}));
        expect(e.stats().elements).toBe(1);
        e.registerFacts(token, facts({}));
        expect(e.stats().elements).toBe(0);
        expect(e.buildCSS()).toBe('');
    });

    it('remembers an element whose style themes nothing, so discovery does not register it again', () => {
        // Most inline styles theme nothing (`top`, `display`, `var()`). Re-registering every
        // one of them each time an ancestor is inserted is the cost upstream's WeakSet avoided.
        const e = makeEngine();
        const token = {};
        e.registerFacts(token, facts({style: 'top:4px'}));
        expect(e.has(token)).toBe(true);
        e.release(token);
        expect(e.has(token)).toBe(false);
    });

    it('forgets an element with no inline attribute left, so one that gains one later is found again', () => {
        const e = makeEngine();
        const token = {};
        e.registerFacts(token, facts({style: 'color:#333'}));
        e.registerFacts(token, facts({}));
        expect(e.has(token)).toBe(false);
    });

    it('keeps tracking an element held only by a deferred count', () => {
        const e = makeEngine();
        const token = {};
        e.registerFacts(token, facts({isSVG: true, isSVGRoot: true, className: 'logo'}));
        expect(e.stats().elements).toBe(1);
    });

    it('forgets every seen element on a sweep, since a sweep can only release the ones it holds', () => {
        // An element whose style themes nothing is seen but not held. Removed in a batch too
        // big to diff, only the sweep runs; if it stayed "seen", discovery would skip it when
        // the page put it back, even with a themable style by then.
        const e = makeEngine();
        const token = {};
        e.registerFacts(token, facts({style: 'top:4px'}));
        e.sweep(() => true);
        expect(e.has(token)).toBe(false);
    });

    it('forgets an ignored element with no inline attribute left', () => {
        const e = makeEngine();
        e.setIgnoreSelectors(['*']);
        const token = {};
        e.registerFacts(token, facts({style: 'color:#333'}));
        e.registerFacts(token, facts({}));
        expect(e.has(token)).toBe(false);
    });

    it('remembers an element the site ignores without holding it', () => {
        const e = makeEngine();
        e.setIgnoreSelectors(['*']);
        const token = {};
        e.registerFacts(token, facts({style: 'color:#333'}));
        expect(e.has(token)).toBe(true);
        expect(e.stats().elements).toBe(0);
    });

    it('sweeps exactly the elements that are gone, with their rules and deferred counts', () => {
        const e = makeEngine();
        const kept = {};
        const gone = {};
        e.registerFacts(kept, facts({style: 'color:#111'}));
        e.registerFacts(gone, facts({style: 'color:#222', isSVG: true, fill: '#fff'}));
        expect(e.stats().deferred.svgFill).toBe(1);

        expect(e.sweep((token) => token !== gone)).toBe(1);
        expect(e.stats().elements).toBe(1);
        expect(e.has(gone)).toBe(false);
        expect(e.buildCSS()).toContain('color:#111');
        expect(e.buildCSS()).not.toContain('color:#222');
        expect(e.stats().deferred.svgFill).toBe(0);
    });

    it('forgets every element on resetRules, so the next pass rediscovers them', () => {
        const e = makeEngine();
        const token = {};
        e.registerFacts(token, facts({style: 'color:#333'}));
        e.resetRules();
        expect(e.has(token)).toBe(false);
        expect(e.stats().elements).toBe(0);
    });

    it('stops writing to a detached sheet (#88)', () => {
        const e = makeEngine();
        const sheet = {textContent: ''} as HTMLStyleElement;
        e.attachSheet(sheet);
        e.detachSheet(sheet);
        e.registerFacts({}, facts({style: 'color:#333'}));
        e.commit();
        expect(sheet.textContent).toBe('');
    });
});

describe('the key budget, from the engine (#68, ADR 0012)', () => {
    const colour = (i: number) => `color:#${i.toString(16).padStart(6, '0')}`;

    it('reports refusals in stats, so crossing the budget is visible rather than silent', () => {
        const e = new InlineStyleEngine({themer: themeIt, expand: expandIt, isValidSelector: acceptAll, maxKeys: 2});
        for (let i = 0; i < 4; i++) {
            e.registerFacts({}, facts({style: colour(i)}));
        }
        expect(e.stats().keys).toBe(2);
        expect(e.stats().overBudget).toBe(2);
    });

    it('asks the DOM layer to sweep when the table is full, and admits the key if that frees room', () => {
        const gone = new Set<object>();
        let sweeps = 0;
        const e: InlineStyleEngine = new InlineStyleEngine({
            themer: themeIt,
            expand: expandIt,
            isValidSelector: acceptAll,
            maxKeys: 2,
            onPressure: () => {
                sweeps++;
                e.sweep((token) => !gone.has(token));
            },
        });
        const a = {};
        const b = {};
        e.registerFacts(a, facts({style: colour(1)}));
        e.registerFacts(b, facts({style: colour(2)}));
        gone.add(a);

        e.registerFacts({}, facts({style: colour(3)}));
        expect(sweeps).toBe(1);
        expect(e.stats().overBudget).toBe(0);
        expect(e.buildCSS()).toContain(colour(3));
        expect(e.buildCSS()).not.toContain(colour(1));
    });

    it('never lets a pressure sweep release the element being registered', () => {
        const e: InlineStyleEngine = new InlineStyleEngine({
            themer: themeIt,
            expand: expandIt,
            isValidSelector: acceptAll,
            maxKeys: 1,
            onPressure: () => e.sweep(() => false),
        });
        const first = {};
        const second = {};
        e.registerFacts(first, facts({style: colour(1)}));
        e.registerFacts(second, facts({style: colour(2)}));
        // The sweep rejected everything, but only `first` was free to go. `elements` is the
        // check that bites: without the guard, `second` keeps its rule but drops out of the
        // strong set, so no later sweep or removal could ever release it.
        expect(e.stats().elements).toBe(1);
        expect(e.has(first)).toBe(false);
        expect(e.buildCSS()).toContain(colour(2));
    });

    it('spaces pressure sweeps out, so a page pinned at the budget does not pay one per element', () => {
        // A sweep visits every registered element. Running one on every refusal would make a
        // page that sits at the budget quadratic in its own size.
        let sweeps = 0;
        const e: InlineStyleEngine = new InlineStyleEngine({
            themer: themeIt,
            expand: expandIt,
            isValidSelector: acceptAll,
            maxKeys: 2,
            onPressure: () => {
                sweeps++;
                e.sweep(() => true);
            },
        });
        for (let i = 0; i < 200; i++) {
            e.registerFacts({}, facts({style: colour(i)}));
        }
        expect(e.stats().overBudget).toBe(198);
        expect(sweeps).toBeGreaterThanOrEqual(1);
        expect(sweeps).toBeLessThanOrEqual(4);
    });
});
