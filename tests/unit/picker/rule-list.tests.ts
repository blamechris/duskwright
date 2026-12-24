/**
 * @jest-environment jsdom
 */
import {reasonText, rowStatusText, rulesToShow, sanitizeStatuses, scopeText} from '../../../src/picker/rule-list';
import type {Rule} from '../../../src/rules/schema';

function rule(n: number, over: Partial<Rule> = {}): Rule {
    return {
        version: 1,
        id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
        scope: {kind: 'origin', value: 'https://example.com'},
        selector: `#el${n}`,
        selectorMeta: {confidence: 1, strategy: 'id', expectedMatches: 1},
        treatment: 'invert',
        enabled: true,
        createdAt: n,
        source: 'user',
        ...over,
    };
}

describe('sanitizeStatuses', () => {
    it('drops malformed entries', () => {
        const good = {id: 'a', selector: '#a', status: 'applied', count: 1};
        const out = sanitizeStatuses([null, 5, good, {...good, selector: {x: 1}}, {...good, status: 'constructor'}, {...good, id: 3}]);
        expect(out).toEqual([good]);
    });

    it('rejects a non-array and caps count and selector length', () => {
        expect(sanitizeStatuses({length: 1})).toEqual([]);
        const many = Array.from({length: 500}, (_, i) => ({id: `${i}`, selector: 'x'.repeat(1000), status: 'applied', count: 1}));
        const out = sanitizeStatuses(many);
        expect(out).toHaveLength(200);
        expect(out[0].selector).toHaveLength(200);
    });
});

test('reasonText does not read inherited properties', () => {
    expect(reasonText('constructor' as any)).toBe('constructor');
    expect(reasonText('no-match')).toBe('matches nothing on this page');
});

describe('rulesToShow', () => {
    const here = rule(1);
    const elsewhere = rule(2, {scope: {kind: 'origin', value: 'https://other.example'}});
    it('lists this page by default and every site on request, newest first', () => {
        expect(rulesToShow([here, elsewhere], 'https://example.com/a', false)).toEqual([here]);
        expect(rulesToShow([here, elsewhere], 'https://example.com/a', true)).toEqual([elsewhere, here]);
    });
    it('keeps disabled rules in scope', () => {
        const off = rule(3, {enabled: false});
        expect(rulesToShow([off], 'https://example.com/', false)).toEqual([off]);
    });
});

test('rowStatusText and scopeText', () => {
    expect(rowStatusText(rule(1, {enabled: false}), [])).toBe('disabled');
    expect(rowStatusText(rule(1), [])).toBe('not evaluated on this page');
    expect(rowStatusText(rule(1), [{id: rule(1).id, selector: '#el1', status: 'applied', count: 1}])).toBe('applied');
    expect(rowStatusText(rule(1), [{id: rule(1).id, selector: '#el1', status: 'no-match', count: 0}])).toBe('matches nothing on this page');
    expect(scopeText(rule(1))).toBe('example.com');
});
