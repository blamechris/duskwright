/**
 * @jest-environment jsdom
 */
import {buildRuleCss} from '../../../src/picker/apply';
import {formatLabel} from '../../../src/picker/overlay';
import {buildPickedRule} from '../../../src/picker/rule';
import type {GeneratedSelector} from '../../../src/picker/selector';

const ID = '3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b';
const generated: GeneratedSelector = {selector: '#site-header', strategy: 'id', confidence: 0.95, expectedMatches: 1};

describe('buildPickedRule', () => {
    it('builds a valid v1 invert rule with the default scope for the URL', () => {
        const rule = buildPickedRule(generated, 'https://example.com/a/b?x=1', ID, 1234);
        expect(rule).toEqual({
            version: 1,
            id: ID,
            scope: {kind: 'prefix', value: 'https://example.com/a'},
            selector: '#site-header',
            selectorMeta: {confidence: 0.95, strategy: 'id', expectedMatches: 1},
            treatment: 'invert',
            enabled: true,
            createdAt: 1234,
            source: 'user',
        });
    });

    it('refuses a selector that does not match exactly one element', () => {
        expect(buildPickedRule({...generated, expectedMatches: 2}, 'https://example.com/', ID, 1)).toBeNull();
        expect(buildPickedRule({...generated, expectedMatches: 0}, 'https://example.com/', ID, 1)).toBeNull();
    });

    it('refuses a URL with no default scope', () => {
        expect(buildPickedRule(generated, 'about:blank', ID, 1)).toBeNull();
    });
});

it('scopes a root-path page to its origin', () => {
    expect(buildPickedRule(generated, 'https://example.com/', ID, 1)?.scope).toEqual({kind: 'origin', value: 'https://example.com'});
});

describe('buildRuleCss', () => {
    it('emits the invert treatment for the rule selector', () => {
        const rule = buildPickedRule(generated, 'https://example.com/', ID, 1)!;
        expect(buildRuleCss(rule)).toBe('#site-header { filter: invert(1) hue-rotate(180deg) !important; }');
    });
});

describe('formatLabel', () => {
    it('shows tag, classes, selector and confidence', () => {
        const el = document.createElement('section');
        el.className = 'a b';
        expect(formatLabel(el, generated)).toEqual(['section.a.b', '#site-header', 'confidence 95%']);
    });

    it('says why a non-unique selector is not saved', () => {
        const el = document.createElement('div');
        expect(formatLabel(el, {...generated, expectedMatches: 3}).pop()).toBe('cannot save: selector matches 3 elements');
    });
});
