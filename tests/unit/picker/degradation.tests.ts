/**
 * @jest-environment jsdom
 */
import {applyUserRules, clearUserRules, getRuleStatuses, onThemeApplied} from '../../../src/picker/apply';
import {classifyMatches, countMatches} from '../../../src/picker/degradation';
import type {Rule} from '../../../src/rules/schema';

const mockInserted: string[] = [];
const mockAcquire = jest.fn();
let mockRules: Rule[] = [];

jest.mock('../../../src/purity/owned-sheet', () => ({
    SLOT_BAND: {USER_RULES: 5},
    acquireSlot: (...args: unknown[]) => mockAcquire(...args),
}));
jest.mock('../../../src/rules/storage', () => ({
    getRulesForUrl: async () => mockRules,
}));

function rule(id: string, selector: string, expectedMatches = 1): Rule {
    return {
        version: 1,
        id,
        scope: {kind: 'origin', value: 'http://localhost'},
        selector,
        selectorMeta: {confidence: 0.9, strategy: 'id', expectedMatches},
        treatment: 'invert',
        enabled: true,
        createdAt: 1,
        source: 'user',
    };
}

beforeAll(() => {
    // jsdom has no constructable stylesheets; this stands in for the one parse `isPlainSelector` does.
    (globalThis as any).CSSStyleSheet = class {
        cssRules: any[] = [];
        insertRule(text: string) {
            const selector = text.replace(/ \{\}$/, '');
            if (/[{;]/.test(selector) || selector.includes('<<')) {
                throw new Error('bad selector');
            }
            this.cssRules.push(new (globalThis as any).CSSStyleRule());
        }
    };
    (globalThis as any).CSSStyleRule = class {
        style = {length: 0};
    };
});

beforeEach(() => {
    mockInserted.length = 0;
    mockAcquire.mockReset();
    mockAcquire.mockImplementation(() => ({
        remove: jest.fn(),
        reset: () => {
            mockInserted.length = 0;
            return {
                cssRules: {get length() {
                    return mockInserted.length;
                }},
                insertRule: (css: string) => mockInserted.push(css),
            };
        },
    }));
    document.body.innerHTML = '<div id="a"></div><p class="two"></p><p class="two"></p>';
    clearUserRules();
});

describe('classifyMatches', () => {
    it('applies between one match and the expected count, degrades outside it', () => {
        expect(classifyMatches(0, 1)).toBe('no-match');
        expect(classifyMatches(1, 1)).toBe('applied');
        expect(classifyMatches(2, 1)).toBe('over-match');
        expect(classifyMatches(1, 2)).toBe('applied');
        expect(classifyMatches(2, 2)).toBe('applied');
        expect(classifyMatches(3, 2)).toBe('over-match');
    });
});

describe('countMatches', () => {
    it('counts matches and reports a selector the engine rejects as null', () => {
        expect(countMatches('#a', document)).toBe(1);
        expect(countMatches('.two', document)).toBe(2);
        expect(countMatches('#missing', document)).toBe(0);
        expect(countMatches('div[', document)).toBeNull();
    });
});

describe('applying rules', () => {
    it('writes only the rules that pass and reports every rule', async () => {
        mockRules = [rule('1', '#a'), rule('2', '#missing'), rule('3', '.two'), rule('4', 'div['), rule('5', '.two', 2)];
        onThemeApplied();
        await applyUserRules();
        expect(mockInserted).toHaveLength(2);
        expect(mockInserted[0]).toContain('#a');
        expect(mockInserted[1]).toContain('.two');
        expect(getRuleStatuses().map(({id, status, count}) => [id, status, count])).toEqual([
            ['1', 'applied', 1], ['2', 'no-match', 0], ['3', 'over-match', 2], ['4', 'invalid', 0], ['5', 'applied', 2],
        ]);
    });

    it('acquires no slot when every rule degrades', async () => {
        mockRules = [rule('1', '#missing')];
        onThemeApplied();
        await applyUserRules();
        expect(mockAcquire).not.toHaveBeenCalled();
        expect(getRuleStatuses()[0].status).toBe('no-match');
    });

    it('evaluates nothing while the document is loading, then on DOMContentLoaded', async () => {
        let state: DocumentReadyState = 'loading';
        const spy = jest.spyOn(document, 'readyState', 'get').mockImplementation(() => state);
        try {
            mockRules = [rule('1', '#a')];
            onThemeApplied();
            await applyUserRules();
            expect(getRuleStatuses()).toEqual([]);
            expect(mockInserted).toHaveLength(0);
            state = 'interactive';
            document.dispatchEvent(new Event('DOMContentLoaded'));
            expect(getRuleStatuses().map((s) => s.status)).toEqual(['applied']);
            expect(mockInserted).toHaveLength(1);
        } finally {
            spy.mockRestore();
        }
    });

    it('re-evaluates on load against the DOM as it is then', async () => {
        mockRules = [rule('1', '#late')];
        onThemeApplied();
        await applyUserRules();
        expect(getRuleStatuses()[0].status).toBe('no-match');
        document.body.insertAdjacentHTML('beforeend', '<div id="late"></div>');
        window.dispatchEvent(new Event('load'));
        expect(getRuleStatuses()[0].status).toBe('applied');
        expect(mockInserted).toHaveLength(1);
    });

    it('clears statuses and stops evaluating when the theme is torn down', async () => {
        mockRules = [rule('1', '#a')];
        onThemeApplied();
        await applyUserRules();
        clearUserRules();
        expect(getRuleStatuses()).toEqual([]);
        window.dispatchEvent(new Event('load'));
        expect(getRuleStatuses()).toEqual([]);
    });
});
