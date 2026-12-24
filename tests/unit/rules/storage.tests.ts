import {deleteRule, getRules, getRulesForUrl, ruleKey, saveRule, setRuleEnabled} from '../../../src/rules/storage';
import type {Rule} from '../../../src/rules/schema';

type Store = Record<string, unknown>;

function makeArea(store: Store, delayMs = 0) {
    const tick = () => new Promise<void>((r) => setTimeout(r, delayMs));
    return {
        async get(keys: null | string | string[]) {
            await tick();
            const all = JSON.parse(JSON.stringify(store));
            if (keys === null) {
                return all;
            }
            const list = typeof keys === 'string' ? [keys] : keys;
            return Object.fromEntries(list.filter((k) => k in all).map((k) => [k, all[k]]));
        },
        async set(items: Store) {
            await tick();
            Object.assign(store, JSON.parse(JSON.stringify(items)));
        },
        async remove(keys: string | string[]) {
            await tick();
            for (const k of typeof keys === 'string' ? [keys] : keys) {
                delete store[k];
            }
        },
    };
}

let local: Store;
let sync: Store;
let syncSet: jest.Mock;

function install(delayMs = 0) {
    local = {};
    sync = {};
    const syncArea = makeArea(sync);
    syncSet = jest.fn(syncArea.set);
    (globalThis as any).chrome = {storage: {local: makeArea(local, delayMs), sync: {...syncArea, set: syncSet}}};
}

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

beforeEach(() => install());
afterAll(() => {
    delete (globalThis as any).chrome;
});

test('saved rule is read back, keyed per rule id, with version 1', async () => {
    const r = rule(1);
    await saveRule(r);
    expect(Object.keys(local)).toEqual([ruleKey(r.id)]);
    expect((local[ruleKey(r.id)] as Rule).version).toBe(1);
    expect(await getRules()).toEqual({rules: [r], invalid: []});
});

test('saving the same id again replaces the record', async () => {
    await saveRule(rule(1));
    await saveRule(rule(1, {enabled: false}));
    const {rules} = await getRules();
    expect(rules).toHaveLength(1);
    expect(rules[0].enabled).toBe(false);
});

test('an invalid rule is rejected and nothing is written', async () => {
    await expect(saveRule(rule(1, {selector: ''}))).rejects.toThrow(/selector/);
    expect(local).toEqual({});
});

test('never writes chrome.storage.sync', async () => {
    await saveRule(rule(1));
    await deleteRule(rule(1).id);
    await getRules();
    expect(syncSet).not.toHaveBeenCalled();
    expect(sync).toEqual({});
});

test('two interleaved saveRule calls both survive', async () => {
    install(5);
    await Promise.all([saveRule(rule(1)), saveRule(rule(2))]);
    const {rules} = await getRules();
    expect(rules.map((r) => r.id).sort()).toEqual([rule(1).id, rule(2).id]);
});

test('many interleaved saves all survive', async () => {
    install(2);
    await Promise.all(Array.from({length: 20}, (_, i) => saveRule(rule(i + 1))));
    expect((await getRules()).rules).toHaveLength(20);
});

test('invalid stored records are dropped and reported without throwing', async () => {
    await saveRule(rule(1));
    local[ruleKey('bad1')] = {version: 1, id: 'bad1'};
    local[ruleKey('bad2')] = 'garbage';
    local[ruleKey('bad3')] = {...rule(3), version: 2};
    local[ruleKey('bad4')] = null;
    local['unrelated'] = {keep: true};
    const {rules, invalid} = await getRules();
    expect(rules.map((r) => r.id)).toEqual([rule(1).id]);
    expect(invalid.map((i) => i.key).sort()).toEqual([ruleKey('bad1'), ruleKey('bad2'), ruleKey('bad3'), ruleKey('bad4')]);
    expect(invalid.every((i) => i.reason.length > 0)).toBe(true);
    expect(local['unrelated']).toEqual({keep: true});
    expect(local[ruleKey('bad2')]).toBe('garbage');
});

test('getRulesForUrl filters by scope and reads storage on every call', async () => {
    const a = rule(1);
    const b = rule(2, {scope: {kind: 'prefix', value: 'https://example.com/docs'}});
    const c = rule(3, {scope: {kind: 'origin', value: 'https://other.com'}});
    await Promise.all([saveRule(a), saveRule(b), saveRule(c)]);
    expect((await getRulesForUrl('https://example.com/docs/x')).map((r) => r.id).sort()).toEqual([a.id, b.id]);
    expect((await getRulesForUrl('https://example.com/blog')).map((r) => r.id)).toEqual([a.id]);
    // simulate a restarted worker: state exists only in storage
    await deleteRule(a.id);
    expect((await getRulesForUrl('https://example.com/blog')).map((r) => r.id)).toEqual([]);
});

test('deleteRule removes only that rule', async () => {
    await saveRule(rule(1));
    await saveRule(rule(2));
    await deleteRule(rule(1).id);
    expect((await getRules()).rules.map((r) => r.id)).toEqual([rule(2).id]);
});

test('a record stored under a key that does not match its id is reported invalid', async () => {
    const r = rule(1);
    local[ruleKey('other-id')] = r;
    const {rules, invalid} = await getRules();
    expect(rules).toEqual([]);
    expect(invalid.map((i) => i.key)).toEqual([ruleKey('other-id')]);
});

test('setRuleEnabled flips only that rule and leaves the rest of the record', async () => {
    await saveRule(rule(1));
    await saveRule(rule(2));
    expect(await setRuleEnabled(rule(1).id, false)).toBe(true);
    const {rules} = await getRules();
    expect(rules.find((r) => r.id === rule(1).id)).toEqual(rule(1, {enabled: false}));
    expect(rules.find((r) => r.id === rule(2).id)!.enabled).toBe(true);
    expect(await setRuleEnabled(rule(1).id, true)).toBe(true);
    expect((await getRules()).rules.find((r) => r.id === rule(1).id)!.enabled).toBe(true);
});

test('setRuleEnabled on a missing or invalid record writes nothing', async () => {
    expect(await setRuleEnabled(rule(9).id, false)).toBe(false);
    local[ruleKey(rule(8).id)] = {junk: true};
    expect(await setRuleEnabled(rule(8).id, false)).toBe(false);
    expect(local[ruleKey(rule(8).id)]).toEqual({junk: true});
    expect(Object.keys(local)).toEqual([ruleKey(rule(8).id)]);
});
