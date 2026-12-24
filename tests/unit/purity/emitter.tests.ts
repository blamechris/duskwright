import {InlineRuleEmitter, MAX_FRAGMENT_CHARS, MAX_LIVE_KEYS} from '../../../src/purity/inline/emitter';
import type {Themer} from '../../../src/purity/inline/emitter';

import {createTableExpander} from '../../../src/purity/inline/expand';

// A stand-in for the engine's colour maths, matching the REAL rule at modify-css.ts:68 —
// themable only when the property name contains `color`, or is fill/stroke/background-image.
//
// The previous version of this stub also accepted the `background` SHORTHAND. That made it more
// permissive than the engine, so every test passed on a design where backgrounds were never
// themed at all — across all 32 fixtures. A stub must be at least as strict as the thing it
// replaces (ADR 0005 D1).
const invert: Themer = (property, value) => {
    const themable = property.includes('color') ||
        ['fill', 'stroke', 'background-image'].includes(property);
    if (!themable) {
        return null;
    }
    return value === '#fff' || value === 'rgb(255, 255, 255)' ? '#111' : '#eee';
};

const expand = createTableExpander({
    'background': [{property: 'background-color', value: 'rgb(255, 255, 255)'}],
    'background:#fff': [{property: 'background-color', value: 'rgb(255, 255, 255)'}],
});

/**
 * The declaration text an emitted rule carries, written out by hand.
 *
 * Every themed property is routed through its marker custom property so a per-site fix can
 * override us on exactly the elements we themed (ADR 0006 D4), and each rule resets that
 * property to `initial` because custom properties inherit and upstream's gate did not.
 *
 * Spelled out here rather than imported from the module under test — a helper that called the
 * production function would assert only that the code equals itself. The suffix map is the
 * short one these tests actually use; a wrong entry fails loudly rather than silently.
 */
const SUFFIX: Record<string, string> = {
    'color': 'color',
    'background-color': 'bgcolor',
    'stroke': 'stroke',
    'fill': 'fill',
};
function decl(property: string, themed: string): string {
    const marker = `--darkreader-inline-${SUFFIX[property]}`;
    return `${marker}: initial; ${property}: var(${marker}, ${themed}) !important`;
}

/** The commonest tier-2 spec: `bgcolor` both themes and emits `background-color`. */
const BG = {themeAs: 'background-color', emitAs: 'background-color'};

const el = () => ({} as object);

describe('InlineRuleEmitter', () => {
    it('emits one rule per distinct declaration', () => {
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'color:#333');
        expect(e.stats().keys).toBe(1);
        expect(e.buildCSS()).toBe(`[style="color:#333"] { ${decl('color', '#eee')}; }`);
    });

    it('shares one rule between elements carrying the same declaration', () => {
        // The whole point of keying by declaration: N elements, one rule.
        const e = new InlineRuleEmitter(invert, expand);
        for (let i = 0; i < 50; i++) {
            e.update(el(), 'color:#333');
        }
        expect(e.stats().keys).toBe(1);
        expect(e.buildCSS().split('\n')).toHaveLength(1);
    });

    it('emits separate rules for the same property at different positions', () => {
        // They need different selectors, so they are genuinely different rules.
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'color:#333');
        e.update(el(), 'color:#333;background:#fff');
        expect(e.stats().keys).toBe(3); // sole color, first color, last background
    });

    it('uses !important, because inline style outranks any selector we can write', () => {
        // This is the specificity win that replaces upstream DELETING the page's declaration.
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'color:#333');
        expect(e.buildCSS()).toContain('!important');
    });

    it('skips declarations the themer declines', () => {
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'width:10px');
        expect(e.stats().keys).toBe(0);
        expect(e.buildCSS()).toBe('');
    });

    describe('un-keyable attributes', () => {
        it('emits nothing for an attribute with a duplicated property', () => {
            const e = new InlineRuleEmitter(invert, expand);
            e.update(el(), 'color:#333;color:#444');
            expect(e.stats().keys).toBe(0);
            expect(e.stats().unkeyable).toBe(2);
        });

        it('skips only the var() declaration and keys the rest', () => {
            // Changed by ADR 0005 D6. The all-or-nothing rule is justified only for a
            // DUPLICATE, where a dead declaration's selector collides with a live one on
            // another element. A var() value simply cannot be keyed; dropping just that
            // declaration collides with nothing, so `background:#fff` is still themed.
            const e = new InlineRuleEmitter(invert, expand);
            e.update(el(), 'color:var(--x);background:#fff');
            expect(e.stats().keys).toBe(1);
            expect(e.stats().unkeyable).toBe(1);
            expect(e.buildCSS()).toContain('background-color');
        });
    });

    describe('reference counting', () => {
        it('keeps the rule while any element still references it', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el(); const b = el();
            e.update(a, 'color:#333');
            e.update(b, 'color:#333');
            e.release(a);
            expect(e.stats().keys).toBe(1);
            e.release(b);
            expect(e.stats().keys).toBe(0);
        });

        it('drops the old key when an element restyles', () => {
            // The repaint case: a virtual-DOM app rewrites the attribute every frame. Without
            // this the key table grows without bound.
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.update(a, 'color:#333');
            e.update(a, 'color:#444');
            expect(e.stats().keys).toBe(1);
            expect(e.buildCSS()).toContain('color:#444');
        });

        it('does not grow when the same element is updated repeatedly with the same value', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            for (let i = 0; i < 100; i++) {
                e.update(a, 'color:#333');
            }
            expect(e.stats().keys).toBe(1);
        });

        it('treats a repeated identical update as a true no-op', () => {
            // The assertion above only checked key COUNT, which nets out to 1 even when the
            // rule is deleted and recreated every call — so it passed while the emitter
            // churned and re-emitted the entire sheet on every repaint. hasChanges is the
            // assertion that actually catches it.
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.update(a, 'color:#333');
            const css = e.buildCSS();
            e.markClean();

            for (let i = 0; i < 10; i++) {
                e.update(a, 'color:#333');
                expect(e.hasChanges).toBe(false);
            }
            expect(e.buildCSS()).toBe(css);
            expect(e.stats().keys).toBe(1);
        });

        it('still returns the element keys on a no-op update', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            const first = e.update(a, 'color:#333');
            expect(e.update(a, 'color:#333')).toEqual(first);
        });

        it('detects a real change after a run of no-ops', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.update(a, 'color:#333');
            e.update(a, 'color:#333');
            e.markClean();
            e.update(a, 'color:#999');
            expect(e.hasChanges).toBe(true);
            expect(e.stats().keys).toBe(1);
        });

        it('re-registers correctly after release, despite the no-op shortcut', () => {
            // release() must clear the remembered attribute, or a later identical update
            // would short-circuit against a rule that no longer exists.
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.update(a, 'color:#333');
            e.release(a);
            expect(e.stats().keys).toBe(0);
            e.update(a, 'color:#333');
            expect(e.stats().keys).toBe(1);
            expect(e.buildCSS()).toContain('color:#333');
        });

        it('releasing an unknown element is a no-op', () => {
            const e = new InlineRuleEmitter(invert, expand);
            expect(() => e.release(el())).not.toThrow();
        });

        it('clearing the attribute releases the keys', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.update(a, 'color:#333');
            e.update(a, null);
            expect(e.stats().keys).toBe(0);
        });
    });

    describe('presentational attributes (tier 2)', () => {
        it('emits an exact attribute match', () => {
            const e = new InlineRuleEmitter(invert, expand);
            e.updateAttribute(el(), 'bgcolor', '#fff', BG);
            expect(e.buildCSS()).toBe(`[bgcolor="#fff"] { ${decl('background-color', '#111')}; }`);
        });

        it('themes by one property and emits another (ADR 0005 D3)', () => {
            // The engine themes SVG `stroke` as a colour but must WRITE `stroke`. Emitting the
            // themed name instead would put `color:` in the rule, which paints no stroke at all.
            const e = new InlineRuleEmitter(invert, expand);
            e.updateAttribute(el(), 'stroke', '#fff', {themeAs: 'color', emitAs: 'stroke'});
            expect(e.buildCSS()).toBe(`[stroke="#fff"] { ${decl('stroke', '#111')}; }`);
        });

        it('restricts a rule to specific element types', () => {
            // How the engine's JavaScript element-type check becomes a selector.
            const e = new InlineRuleEmitter(invert, expand);
            e.updateAttribute(el(), 'stroke', '#fff', {
                themeAs: 'border-color', emitAs: 'stroke', tags: ['line', 'text'],
            });
            expect(e.buildCSS()).toContain('line[stroke="#fff"], text[stroke="#fff"]');
        });

        it('supports the complementary :not() case', () => {
            const e = new InlineRuleEmitter(invert, expand);
            e.updateAttribute(el(), 'stroke', '#fff', {
                themeAs: 'color', emitAs: 'stroke', qualifier: ':not(line):not(text)',
            });
            expect(e.buildCSS()).toContain('[stroke="#fff"]:not(line):not(text)');
        });

        it('keeps the two halves of the line/text split as separate rules', () => {
            // If the shape were not part of the key these would collapse into one rule, and
            // one of the two element groups would be themed with the wrong modifier.
            const e = new InlineRuleEmitter(invert, expand);
            e.updateAttribute(el(), 'stroke', '#fff', {
                themeAs: 'border-color', emitAs: 'stroke', tags: ['line', 'text'],
            });
            e.updateAttribute(el(), 'stroke', '#fff', {
                themeAs: 'color', emitAs: 'stroke', qualifier: ':not(line):not(text)',
            });
            expect(e.stats().keys).toBe(2);
        });

        it('shares one rule across elements with the same attribute value', () => {
            const e = new InlineRuleEmitter(invert, expand);
            for (let i = 0; i < 20; i++) {
                e.updateAttribute(el(), 'bgcolor', '#fff', BG);
            }
            expect(e.stats().keys).toBe(1);
        });

        it('treats an unchanged attribute as a true no-op', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.updateAttribute(a, 'bgcolor', '#fff', BG);
            e.markClean();
            e.updateAttribute(a, 'bgcolor', '#fff', BG);
            expect(e.hasChanges).toBe(false);
        });

        it('releases the old rule when the attribute value changes', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.updateAttribute(a, 'bgcolor', '#fff', BG);
            e.updateAttribute(a, 'bgcolor', '#000', BG);
            expect(e.stats().keys).toBe(1);
            expect(e.buildCSS()).toContain('[bgcolor="#000"]');
        });

        it('releases the rule when the attribute is removed', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.updateAttribute(a, 'bgcolor', '#fff', BG);
            e.updateAttribute(a, 'bgcolor', null, BG);
            expect(e.stats().keys).toBe(0);
        });

        it('keeps style and attribute keys independent on one element', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.update(a, 'color:#333');
            e.updateAttribute(a, 'bgcolor', '#fff', BG);
            expect(e.stats().keys).toBe(2);
        });

        it('release() drops attribute rules for an element with NO style attribute', () => {
            // The leak: release() used to return early when there was no tier-1 registration,
            // so an element carrying only presentational attributes never had its tier-2 rules
            // freed. Reachable by every <rect fill="..."> in svg-heavy.html.
            //
            // The test below passes even with the bug present, because it calls update() first
            // and so never takes the short-circuit path. This one is the actual regression.
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.updateAttribute(a, 'stroke', '#fff', {themeAs: 'color', emitAs: 'stroke'});
            expect(e.stats().keys).toBe(1);
            e.release(a);
            expect(e.stats().keys).toBe(0);
        });

        it('release() drops the element\'s attribute rules too', () => {
            // Without this a removed element leaks its tier-2 rules forever.
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.update(a, 'color:#333');
            e.updateAttribute(a, 'bgcolor', '#fff', BG);
            e.release(a);
            expect(e.stats().keys).toBe(0);
        });

        it('escapes a hostile attribute value', () => {
            const e = new InlineRuleEmitter(invert, expand);
            e.updateAttribute(el(), 'bgcolor', '#fff" i],*{x:y}[a="', BG);
            expect(e.buildCSS()).toContain('\\"');
        });
    });

    describe('oversized fragments', () => {
        it('skips a fragment beyond the memory guard', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const huge = `background-image:url(data:image/png;base64,${'x'.repeat(MAX_FRAGMENT_CHARS)})`;
            e.update(el(), huge);
            expect(e.stats().keys).toBe(0);
            expect(e.stats().oversized).toBe(1);
        });

        it('keeps a fragment just under the guard', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const value = 'y'.repeat(MAX_FRAGMENT_CHARS - 'color:'.length - 10);
            e.update(el(), `color:${value}`);
            expect(e.stats().oversized).toBe(0);
            expect(e.stats().keys).toBe(1);
        });
    });

    describe('change tracking', () => {
        it('reports changes when a rule is added or removed, not on a no-op update', () => {
            const e = new InlineRuleEmitter(invert, expand);
            const a = el();
            e.update(a, 'color:#333');
            expect(e.hasChanges).toBe(true);
            e.markClean();

            e.update(el(), 'color:#333'); // shares the existing rule
            expect(e.hasChanges).toBe(false); // nothing to re-emit

            e.update(el(), 'color:#999'); // new rule
            expect(e.hasChanges).toBe(true);
        });
    });

    it('clear() drops everything', () => {
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'color:#333');
        e.clear();
        expect(e.stats().keys).toBe(0);
        expect(e.buildCSS()).toBe('');
    });

    it('re-themes an unchanged element after clear()', () => {
        // The no-op shortcut is a cache, and this is its invalidation path. Without it,
        // clear() left the shortcut claiming the element was still registered, so the next
        // identical update short-circuited against a deleted rule and the element was never
        // themed again — empty CSS, silently.
        const e = new InlineRuleEmitter(invert, expand);
        const a = el();
        e.update(a, 'color:#333');
        e.clear();
        e.update(a, 'color:#333');
        expect(e.stats().keys).toBe(1);
        expect(e.buildCSS()).toContain('color:#333');
    });
});


// The defect ADR 0005 D1 exists to fix, asserted directly.
describe('shorthand expansion (ADR 0005 D1)', () => {
    it('themes background-color from an authored `background` shorthand', () => {
        // Before D1 this emitted NOTHING: the deriver saw the authored `background`, the
        // engine's themer only accepts names containing `color`, and the result across all 32
        // corpus fixtures was text darkened with backgrounds left white.
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'background:#fff');
        expect(e.stats().keys).toBe(1);
        const css = e.buildCSS();
        expect(css).toContain('background-color:');
        // The SELECTOR still keys the authored text, or it would not match the element.
        expect(css).toContain('[style="background:#fff"]');
    });

    it('keys the authored fragment while theming the expanded property', () => {
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'background:#fff');
        // Authored on the left of the brace, expanded on the right. That asymmetry IS the fix.
        expect(e.buildCSS()).toBe(`[style="background:#fff"] { ${decl('background-color', '#111')}; }`);
    });

    it('emits one rule with several declarations when a shorthand expands to several', () => {
        const multi = createTableExpander({
            'border': [
                {property: 'border-top-color', value: 'rgb(51, 51, 51)'},
                {property: 'border-left-color', value: 'rgb(51, 51, 51)'},
            ],
        });
        const e = new InlineRuleEmitter(invert, multi);
        e.update(el(), 'border:1px solid #333');
        expect(e.stats().keys).toBe(1);
        const css = e.buildCSS();
        expect(css).toContain('border-top-color:');
        expect(css).toContain('border-left-color:');
    });

    it('skips a declaration whose expansion themes nothing', () => {
        const e = new InlineRuleEmitter(invert, createTableExpander({
            'margin': [{property: 'margin-top', value: '1px'}],
        }));
        e.update(el(), 'margin:1px');
        expect(e.stats().keys).toBe(0);
    });
});

describe('lifecycle bugs a WeakMap shortcut can hide', () => {
    const BGCOLOR = {themeAs: 'background-color', emitAs: 'background-color'};

    it('re-themes a presentational attribute after clear()', () => {
        // `updateAttribute` short-circuits when the slot already holds this key — but `clear()`
        // cannot empty a WeakMap, so without a generation check the element still claims a rule
        // that was deleted, returns early, and is never themed again. Exactly the bug the
        // generation counter was added for on tier 1, missed on tier 2.
        const e = new InlineRuleEmitter(invert, expand);
        const t = el();
        e.updateAttribute(t, 'bgcolor', '#fff', BGCOLOR);
        expect(e.stats().keys).toBe(1);

        e.clear();
        e.updateAttribute(t, 'bgcolor', '#fff', BGCOLOR);
        expect(e.stats().keys).toBe(1);
        expect(e.buildCSS()).toContain('[bgcolor="#fff"]');
    });

    it('does not let a stale slot release another element\'s rule', () => {
        // After clear(), a stale slot names a key that no longer exists. If a DIFFERENT element
        // has since recreated that key, releasing the stale slot decrements a live rule to zero
        // and deletes it — un-theming an element that never changed.
        const e = new InlineRuleEmitter(invert, expand);
        const stale = el();
        e.updateAttribute(stale, 'bgcolor', '#fff', BGCOLOR);
        e.clear();

        const fresh = el();
        e.updateAttribute(fresh, 'bgcolor', '#fff', BGCOLOR);
        e.release(stale); // the stale element goes away

        expect(e.stats().keys).toBe(1);
        expect(e.buildCSS()).toContain('[bgcolor="#fff"]');
    });

    it('keeps tier-2 rules alive when the style attribute changes', () => {
        // `update()` releases this element's declaration keys. Releasing the whole token takes
        // the attribute rules with it, and the caller registers those AFTER the style attribute
        // — so every style change silently un-themes every bgcolor, stroke and fill on the same
        // element until the next full pass.
        const e = new InlineRuleEmitter(invert, expand);
        const t = el();
        e.updateAttribute(t, 'bgcolor', '#fff', BGCOLOR);
        e.update(t, 'color:#333');
        expect(e.buildCSS()).toContain('[bgcolor="#fff"]');

        // And again on a genuine change, which is the path the "correct" ordering still hits.
        e.update(t, 'color:#444');
        expect(e.buildCSS()).toContain('[bgcolor="#fff"]');
        expect(e.stats().keys).toBe(2);
    });

    it('still releases both tiers when the element itself goes away', () => {
        const e = new InlineRuleEmitter(invert, expand);
        const t = el();
        e.update(t, 'color:#333');
        e.updateAttribute(t, 'bgcolor', '#fff', BGCOLOR);
        e.release(t);
        expect(e.stats().keys).toBe(0);
    });
});

describe('the tier-1 half of the same stale-key bug', () => {
    // The tier-2 tests above have exact twins here. Fixing one half and not the other is the
    // pattern this epic keeps repeating, so both halves are asserted side by side.

    it('does not let a stale declaration release another element\'s rule', () => {
        const e = new InlineRuleEmitter(invert, expand);
        const stale = el();
        e.update(stale, 'color:#333');
        e.clear();

        const fresh = el();
        e.update(fresh, 'color:#333');
        e.release(stale);

        expect(e.stats().keys).toBe(1);
        expect(e.buildCSS()).toContain('[style="color:#333"]');
    });

    it('does not corrupt the refcount when a stale element re-registers', () => {
        // The nastier shape: nothing looks wrong at the time. The stale element releases the
        // live rule and immediately recreates it, so refs reads 1 for two elements — and the
        // NEXT release un-themes an element that never changed.
        const e = new InlineRuleEmitter(invert, expand);
        const stale = el();
        e.update(stale, 'color:#333');
        e.clear();

        const fresh = el();
        e.update(fresh, 'color:#333');
        e.update(stale, 'color:#333');
        e.release(fresh);

        expect(e.stats().keys).toBe(1);
        expect(e.buildCSS()).toContain('[style="color:#333"]');
    });

    it('re-themes a declaration after clear(), like tier 2 does', () => {
        const e = new InlineRuleEmitter(invert, expand);
        const t = el();
        e.update(t, 'color:#333');
        e.clear();
        e.update(t, 'color:#333');
        expect(e.stats().keys).toBe(1);
    });
});

describe('the catalog gate (ADR 0006 D4)', () => {
    // Upstream's `[data-darkreader-inline-fill] { fill: var(--darkreader-inline-fill) }` was the
    // ONLY consumer of the catalog's `--darkreader-inline-fill` declarations, and that is what
    // made a per-site fix apply to exactly the elements the engine had themed. Our rules take
    // over that role. Three earlier attempts approximated the gate with a presence selector and
    // all three were wrong, in both directions.

    it('reads the marker property with the themed value as fallback', () => {
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'color:#333');
        expect(e.buildCSS()).toContain('color: var(--darkreader-inline-color, #eee) !important');
    });

    it('resets the marker property to initial on every rule', () => {
        // Custom properties inherit and upstream's gate did not: it declared the property inline
        // on each themed element, so a themed descendant carried its own value. We declare
        // nothing, so without this a themed <path> inside a catalog-targeted <svg> inherits the
        // site fix's colour instead of its own. Measured in Chromium — see the purity spec.
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'color:#333');
        expect(e.buildCSS()).toContain('--darkreader-inline-color: initial;');
    });

    it('applies to tier 2 as well, since the catalog gates both the same way', () => {
        const e = new InlineRuleEmitter(invert, expand);
        e.updateAttribute(el(), 'bgcolor', '#fff', BG);
        const css = e.buildCSS();
        expect(css).toContain('--darkreader-inline-bgcolor: initial;');
        expect(css).toContain('background-color: var(--darkreader-inline-bgcolor, #111) !important');
    });

    it('leaves a property with no marker alone', () => {
        // Only the thirteen properties upstream had markers for are routed. Wrapping the rest
        // would add a var() lookup and a reset for a property no catalog rule can target.
        const e = new InlineRuleEmitter(invert, createTableExpander({
            'caret-color': [{property: 'caret-color', value: '#333'}],
        }));
        e.update(el(), 'caret-color:#333');
        const css = e.buildCSS();
        expect(css).toContain('caret-color: #eee !important');
        expect(css).not.toContain('var(');
    });
});

describe('cascade order between the two tiers', () => {
    // The page's own cascade is unambiguous: `bgcolor` is a presentational hint, ranking below
    // every author rule, and `style` is inline, outranking them all. Our two families are both
    // (0,1,0) and both `!important`, so DOCUMENT ORDER is the only thing deciding — and it has
    // to reproduce that ranking.
    it('emits tier 2 before tier 1, whichever was registered first', () => {
        // Registered attribute-first here and style-first below, because the bug this guards is
        // exactly "whichever rule happened to be created first on the whole page wins".
        const a = new InlineRuleEmitter(invert, expand);
        const e1 = el();
        a.updateAttribute(e1, 'bgcolor', '#fff', BG);
        a.update(e1, 'background:#fff');

        const b = new InlineRuleEmitter(invert, expand);
        const e2 = el();
        b.update(e2, 'background:#fff');
        b.updateAttribute(e2, 'bgcolor', '#fff', BG);

        for (const css of [a.buildCSS(), b.buildCSS()]) {
            const lines = css.split('\n');
            expect(lines).toHaveLength(2);
            expect(lines[0]).toContain('[bgcolor=');
            expect(lines[1]).toContain('[style');
        }
    });
});

describe('the ignore qualifier', () => {
    it('is appended to every rule, in both tiers', () => {
        const e = new InlineRuleEmitter(invert, expand);
        const t = el();
        e.update(t, 'color:#333');
        e.updateAttribute(t, 'bgcolor', '#fff', BG);
        e.setIgnoreQualifier(':not(.entry-content *)');
        for (const line of e.buildCSS().split('\n')) {
            expect(line).toContain(':not(.entry-content *) {');
        }
    });

    it('lands on rules created BEFORE it was set, not just after', () => {
        // Applied at build time rather than baked into each rule. Baking it in leaves every rule
        // created before the site's fixes arrived silently un-excluded.
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'color:#333');
        e.setIgnoreQualifier(':not(.x)');
        expect(e.buildCSS()).toContain('[style="color:#333"]:not(.x)');
    });

    it('qualifies a tag-restricted rule as ONE compound, not just its last alternative', () => {
        // `line[stroke="#333"], text[stroke="#333"]` is a selector LIST. Appending `:not(...)`
        // to that lands on `text` only, and the `line` half stops being excluded — the same
        // shape of bug as the `:not()` ordering and `:is()` compound issues before it.
        const e = new InlineRuleEmitter(invert, expand);
        e.updateAttribute(el(), 'stroke', '#333', {
            themeAs: 'border-color', emitAs: 'stroke', tags: ['line', 'text'],
        });
        e.setIgnoreQualifier(':not(.x)');
        const selector = e.buildCSS().split(' {')[0];
        expect(selector).toBe(':is(line[stroke="#333"], text[stroke="#333"]):not(.x)');
    });

    it('marks the sheet dirty so a change actually reaches the page', () => {
        const e = new InlineRuleEmitter(invert, expand);
        e.update(el(), 'color:#333');
        e.markClean();
        e.setIgnoreQualifier(':not(.x)');
        expect(e.hasChanges).toBe(true);
        e.markClean();
        e.setIgnoreQualifier(':not(.x)'); // unchanged — must not churn the sheet
        expect(e.hasChanges).toBe(false);
    });
});

describe('themeValue (a legacy attribute themed from a repaired value)', () => {
    it('themes the repaired value but selects on the raw one', () => {
        // `<td bgcolor="fff">` renders white. Theming `fff` parses as nothing; selecting on
        // `#fff` matches nothing. Both are needed and they are not the same string.
        const e = new InlineRuleEmitter(invert, expand);
        e.updateAttribute(el(), 'bgcolor', 'fff', {...BG, themeValue: '#fff'});
        // invert maps #fff -> #111; without themeValue the stub sees `fff` and answers #eee.
        expect(e.buildCSS()).toBe(`[bgcolor="fff"] { ${decl('background-color', '#111')}; }`);
    });
});

describe('the key budget (#68, ADR 0012)', () => {
    // Distinct declarations, one per element, so each element needs a key of its own.
    const colour = (i: number) => `color:#${i.toString(16).padStart(6, '0')}`;

    it('refuses a new key once the table is full, and counts the refusal', () => {
        const e = new InlineRuleEmitter(invert, expand, {maxKeys: 3});
        for (let i = 0; i < 5; i++) {
            e.update(el(), colour(i));
        }
        expect(e.stats().keys).toBe(3);
        expect(e.stats().overBudget).toBe(2);
    });

    it('still shares a key that already exists when the table is full', () => {
        // The budget caps distinct keys, not elements. A full table must keep theming every
        // element whose declaration it already holds.
        const e = new InlineRuleEmitter(invert, expand, {maxKeys: 1});
        e.update(el(), 'color:#333');
        expect(e.update(el(), 'color:#333')).toHaveLength(1);
        expect(e.stats().overBudget).toBe(0);
    });

    it('retries a refused element on its next identical update, once there is room', () => {
        // The identical-attribute shortcut is a cache. Caching a refusal would leave the element
        // unthemed for good, even after the elements crowding it out were removed.
        const e = new InlineRuleEmitter(invert, expand, {maxKeys: 1});
        const first = el();
        const second = el();
        e.update(first, colour(1));
        expect(e.update(second, colour(2))).toEqual([]);

        e.release(first);
        expect(e.update(second, colour(2))).toHaveLength(1);
        expect(e.buildCSS()).toContain(colour(2));
    });

    it('keeps refcounts right when only part of an attribute fits', () => {
        const e = new InlineRuleEmitter(invert, expand, {maxKeys: 1});
        const token = el();
        expect(e.update(token, 'color:#111;border-color:#222')).toHaveLength(1);
        expect(e.stats().overBudget).toBe(1);
        // A retry must not double-count the key the first attempt already took.
        e.update(token, 'color:#111;border-color:#222');
        e.release(token);
        expect(e.stats().keys).toBe(0);
    });

    it('asks for room before refusing, and uses it if some was freed', () => {
        const e = new InlineRuleEmitter(invert, expand, {
            maxKeys: 1,
            onPressure: () => e.release(stale),
        });
        const stale = el();
        e.update(stale, colour(1));
        expect(e.update(el(), colour(2))).toHaveLength(1);
        expect(e.stats().overBudget).toBe(0);
        expect(e.buildCSS()).not.toContain(colour(1));
    });

    it('applies to presentational attributes too', () => {
        const e = new InlineRuleEmitter(invert, expand, {maxKeys: 1});
        e.updateAttribute(el(), 'bgcolor', '#fff', BG);
        const late = el();
        expect(e.updateAttribute(late, 'bgcolor', '#eee', BG)).toBeNull();
        expect(e.stats().overBudget).toBe(1);

        e.clear();
        expect(e.stats().overBudget).toBe(0);
        expect(e.updateAttribute(late, 'bgcolor', '#eee', BG)).not.toBeNull();
    });

    it('defaults to MAX_LIVE_KEYS', () => {
        const e = new InlineRuleEmitter(invert, expand);
        for (let i = 0; i < MAX_LIVE_KEYS + 10; i++) {
            e.update(el(), colour(i));
        }
        expect(e.stats().keys).toBe(MAX_LIVE_KEYS);
        expect(e.stats().overBudget).toBe(10);
    });
});
