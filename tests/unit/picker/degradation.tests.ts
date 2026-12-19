/**
 * @jest-environment jsdom
 */
import {applyUserRules, clearUserRules, getRuleStatuses, onThemeApplied} from '../../../src/picker/apply';
import {classifyMatches, countMatches} from '../../../src/picker/degradation';
import type {Rule} from '../../../src/rules/schema';

const mockInserted: string[] = [];
const mockAcquire = jest.fn();
const mockRemove = jest.fn();
const mockReadRules = jest.fn<Promise<Rule[]>, [string]>();
const navigation = new EventTarget();
type StorageListener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;
const storageListeners = new Set<StorageListener>();
const storageChanges = {
    addListener: jest.fn((listener: StorageListener) => storageListeners.add(listener)),
    removeListener: jest.fn((listener: StorageListener) => storageListeners.delete(listener)),
};
let mockRules: Rule[] = [];

jest.mock('../../../src/purity/owned-sheet', () => ({
    SLOT_BAND: {USER_RULES: 5},
    acquireSlot: (...args: unknown[]) => mockAcquire(...args),
}));
jest.mock('../../../src/rules/storage', () => ({
    RULE_KEY_PREFIX: 'duskwright.rule.',
    getRulesForUrl: (url: string) => mockReadRules(url),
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
    Object.defineProperty(window, 'navigation', {configurable: true, value: navigation});
    Object.defineProperty(globalThis, 'chrome', {configurable: true, value: {storage: {onChanged: storageChanges}}});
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
    history.replaceState(null, '', '/');
    mockReadRules.mockReset();
    mockReadRules.mockImplementation(async () => mockRules);
    mockRemove.mockReset();
    mockRemove.mockImplementation(() => {
        mockInserted.length = 0;
    });
    mockInserted.length = 0;
    mockAcquire.mockReset();
    mockAcquire.mockImplementation(() => ({
        remove: mockRemove,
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
});

afterEach(() => {
    clearUserRules();
    storageChanges.addListener.mockClear();
    storageChanges.removeListener.mockClear();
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

    it('refreshes the current URL on push, replace, back and forward navigation', async () => {
        const rulesByPath: Record<string, Rule[]> = {
            '/': [rule('home', '#a')],
            '/pushed': [rule('pushed', '#a')],
            '/replaced': [rule('replaced', '#a')],
        };
        mockReadRules.mockImplementation(async (url) => rulesByPath[new URL(url).pathname]);
        onThemeApplied();
        await Promise.resolve();
        expect(getRuleStatuses().map(({id}) => id)).toEqual(['home']);

        history.pushState(null, '', '/pushed');
        navigation.dispatchEvent(new Event('currententrychange'));
        expect(mockInserted).toHaveLength(0);
        await Promise.resolve();
        expect(getRuleStatuses().map(({id}) => id)).toEqual(['pushed']);

        history.replaceState(null, '', '/replaced');
        navigation.dispatchEvent(new Event('currententrychange'));
        await Promise.resolve();
        expect(getRuleStatuses().map(({id}) => id)).toEqual(['replaced']);

        async function traverse(delta: number): Promise<void> {
            await new Promise<void>((resolve) => {
                window.addEventListener('popstate', () => {
                    navigation.dispatchEvent(new Event('currententrychange'));
                    resolve();
                }, {once: true});
                history.go(delta);
            });
        }
        await traverse(-1);
        expect(getRuleStatuses().map(({id}) => id)).toEqual(['home']);
        await traverse(1);
        expect(getRuleStatuses().map(({id}) => id)).toEqual(['replaced']);
    });

    it('refreshes for changes to local rule keys and ignores unrelated storage writes', async () => {
        mockRules = [rule('saved', '#a')];
        onThemeApplied();
        await Promise.resolve();

        const emit = (key: string, area: string) => {
            storageListeners.forEach((listener) => listener({[key]: {}}, area));
        };
        mockRules = [];
        emit('unrelated', 'local');
        emit('duskwright.rule.saved', 'sync');
        await Promise.resolve();
        expect(mockReadRules).toHaveBeenCalledTimes(1);
        expect(mockInserted).toHaveLength(1);

        emit('duskwright.rule.saved', 'local');
        await Promise.resolve();
        expect(mockReadRules).toHaveBeenCalledTimes(2);
        expect(getRuleStatuses()).toEqual([]);
        expect(mockInserted).toHaveLength(0);
    });

    it.each([false, true])('ignores a stale read after a newer apply (theme restarted: %s)', async (restart) => {
        let resolveStale!: (rules: Rule[]) => void;
        onThemeApplied();
        mockReadRules.mockReturnValueOnce(new Promise((resolve) => {
            resolveStale = resolve;
        }));
        const stale = applyUserRules();
        if (restart) {
            clearUserRules();
            onThemeApplied();
        }
        mockRules = [rule('latest', '#a')];
        await applyUserRules();
        resolveStale([rule('stale', '#missing')]);
        await stale;
        expect(getRuleStatuses().map(({id}) => id)).toEqual(['latest']);
        expect(mockInserted).toHaveLength(1);
    });

    it('removes listeners and disregards a pending refresh when the theme is cleared', async () => {
        onThemeApplied();
        onThemeApplied();
        await Promise.resolve();
        expect(storageListeners.size).toBe(1);
        expect(storageChanges.addListener).toHaveBeenCalledTimes(1);

        let resolvePending!: (rules: Rule[]) => void;
        mockReadRules.mockReturnValueOnce(new Promise((resolve) => {
            resolvePending = resolve;
        }));
        const pending = applyUserRules();
        clearUserRules();
        resolvePending([rule('pending', '#a')]);
        await pending;
        expect(storageListeners.size).toBe(0);
        const readCount = mockReadRules.mock.calls.length;
        navigation.dispatchEvent(new Event('currententrychange'));
        await applyUserRules();
        expect(mockReadRules).toHaveBeenCalledTimes(readCount);
        expect(getRuleStatuses()).toEqual([]);
        expect(mockInserted).toHaveLength(0);
    });

    it('clears its slot if the extension context is invalidated during listener removal', async () => {
        mockRules = [rule('saved', '#a')];
        onThemeApplied();
        await Promise.resolve();
        storageChanges.removeListener.mockImplementationOnce((listener) => {
            storageListeners.delete(listener);
            throw new Error('Extension context invalidated.');
        });
        clearUserRules();
        expect(storageChanges.removeListener).toHaveBeenCalledTimes(1);
        expect(getRuleStatuses()).toEqual([]);
        expect(mockInserted).toHaveLength(0);
    });

    it('tears down when the current read discovers an invalidated extension context', async () => {
        mockRules = [rule('saved', '#a')];
        onThemeApplied();
        await Promise.resolve();
        expect(mockInserted).toHaveLength(1);

        mockReadRules.mockRejectedValueOnce(new Error('Extension context invalidated.'));
        await applyUserRules();
        expect(getRuleStatuses()).toEqual([]);
        expect(mockInserted).toHaveLength(0);
        expect(storageListeners.size).toBe(0);
    });
});
