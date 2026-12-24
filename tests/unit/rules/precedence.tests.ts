import {compareRulePrecedence, SCOPE_SPECIFICITY, sortByPrecedence, winningRule} from '../../../src/rules/precedence';
import type {PrecedenceFields} from '../../../src/rules/precedence';
import type {ScopeKind, Treatment} from '../../../src/rules/schema';

const KINDS: ScopeKind[] = ['exact', 'prefix', 'origin', 'pattern'];
const POSITIVE: Treatment[] = ['invert', 'recolor', 'background-only'];
const TREATMENTS: Treatment[] = [...POSITIVE, 'exclude'];

let next = 0;
function rule(kind: ScopeKind, treatment: Treatment, createdAt: number, id?: string): PrecedenceFields {
    next++;
    return {id: id ?? `id-${String(next).padStart(4, '0')}`, scope: {kind, value: 'https://example.com/'}, treatment, createdAt};
}

const winner = (a: PrecedenceFields, b: PrecedenceFields) => (compareRulePrecedence(a, b) < 0 ? a : b);

describe('scope specificity', () => {
    test('exact > prefix > origin > pattern', () => {
        expect(SCOPE_SPECIFICITY.exact).toBeGreaterThan(SCOPE_SPECIFICITY.prefix);
        expect(SCOPE_SPECIFICITY.prefix).toBeGreaterThan(SCOPE_SPECIFICITY.origin);
        expect(SCOPE_SPECIFICITY.origin).toBeGreaterThan(SCOPE_SPECIFICITY.pattern);
    });

    // Every ordered pair of scope kinds, for every pair of positive treatments, in both argument
    // orders, with the less specific rule created later so recency cannot be what decides it.
    for (const more of KINDS) {
        for (const less of KINDS) {
            if (SCOPE_SPECIFICITY[more] <= SCOPE_SPECIFICITY[less]) {
                continue;
            }
            for (const t1 of POSITIVE) {
                for (const t2 of POSITIVE) {
                    test(`${more}/${t1} beats a later ${less}/${t2}`, () => {
                        const specific = rule(more, t1, 1000);
                        const general = rule(less, t2, 2000);
                        expect(winner(specific, general)).toBe(specific);
                        expect(winner(general, specific)).toBe(specific);
                    });
                }
            }
        }
    }
});

describe('equal specificity', () => {
    for (const kind of KINDS) {
        for (const t1 of TREATMENTS) {
            for (const t2 of TREATMENTS) {
                if ((t1 === 'exclude') !== (t2 === 'exclude')) {
                    continue;
                }
                test(`${kind}: a later ${t2} beats an earlier ${t1}`, () => {
                    const earlier = rule(kind, t1, 1000);
                    const later = rule(kind, t2, 2000);
                    expect(winner(earlier, later)).toBe(later);
                    expect(winner(later, earlier)).toBe(later);
                });
            }
        }
    }

    test('equal createdAt is broken by id, in both argument orders', () => {
        const a = rule('prefix', 'invert', 1000, 'aaaaaaaa-0000-4000-8000-000000000000');
        const b = rule('prefix', 'invert', 1000, 'bbbbbbbb-0000-4000-8000-000000000000');
        expect(winner(a, b)).toBe(a);
        expect(winner(b, a)).toBe(a);
    });

    test('a rule compares equal only to itself', () => {
        const a = rule('origin', 'invert', 1000);
        expect(compareRulePrecedence(a, a)).toBe(0);
    });
});

describe('exclude', () => {
    // Exclude against every positive treatment at every specificity pairing: equal, greater and
    // smaller. It wins all of them, and recency does not matter.
    for (const excludeKind of KINDS) {
        for (const positiveKind of KINDS) {
            for (const positive of POSITIVE) {
                for (const [excludeAt, positiveAt] of [[1000, 2000], [2000, 1000]]) {
                    const relation = SCOPE_SPECIFICITY[positiveKind] > SCOPE_SPECIFICITY[excludeKind] ? 'more specific' : SCOPE_SPECIFICITY[positiveKind] === SCOPE_SPECIFICITY[excludeKind] ? 'equally specific' : 'less specific';
                    const recency = excludeAt < positiveAt ? 'later' : 'earlier';
                    test(`${excludeKind}/exclude beats a ${relation}, ${recency} ${positiveKind}/${positive}`, () => {
                        const exclude = rule(excludeKind, 'exclude', excludeAt);
                        const other = rule(positiveKind, positive, positiveAt);
                        expect(winner(exclude, other)).toBe(exclude);
                        expect(winner(other, exclude)).toBe(exclude);
                    });
                }
            }
        }
    }

    test('between two excludes, the more specific wins, then the later', () => {
        const general = rule('origin', 'exclude', 3000);
        const specific = rule('exact', 'exclude', 1000);
        const specificLater = rule('exact', 'exclude', 2000);
        expect(winningRule([general, specific, specificLater])).toBe(specificLater);
    });
});

// Deterministic pseudo-random rule sets (mulberry32), so a failure reproduces from its seed.
function random(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function randomRules(rand: () => number, count: number): PrecedenceFields[] {
    const pick = <T>(items: readonly T[]) => items[Math.floor(rand() * items.length)];
    // Few distinct timestamps and ids so that ties are common.
    return Array.from({length: count}, (_, i) => ({
        id: `r${Math.floor(rand() * count * 2)}-${i}`,
        scope: {kind: pick(KINDS), value: 'https://example.com/'},
        treatment: pick(TREATMENTS),
        createdAt: Math.floor(rand() * 4),
    }));
}

function shuffled<T>(items: readonly T[], rand: () => number): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

describe('total order (property tests over seeded random rule sets)', () => {
    const SEEDS = Array.from({length: 200}, (_, i) => i + 1);
    const sign = (n: number) => Math.sign(n);

    test('antisymmetric: compare(a, b) = -compare(b, a), and zero only for the same rule', () => {
        for (const seed of SEEDS) {
            const rules = randomRules(random(seed), 8);
            for (const a of rules) {
                for (const b of rules) {
                    expect(sign(compareRulePrecedence(a, b)) + sign(compareRulePrecedence(b, a))).toBe(0);
                    // Ids are unique here, as they are in storage.
                    expect(compareRulePrecedence(a, b) === 0).toBe(a === b);
                }
            }
        }
    });

    test('transitive: no cycles', () => {
        for (const seed of SEEDS) {
            const rules = randomRules(random(seed), 7);
            for (const a of rules) {
                for (const b of rules) {
                    for (const c of rules) {
                        if (compareRulePrecedence(a, b) < 0 && compareRulePrecedence(b, c) < 0) {
                            expect(compareRulePrecedence(a, c)).toBeLessThan(0);
                        }
                    }
                }
            }
        }
    });

    test('deterministic: any input order gives the same order and the same winner', () => {
        for (const seed of SEEDS) {
            const rand = random(seed);
            const rules = randomRules(rand, 10);
            const expected = sortByPrecedence(rules).map((r) => r.id);
            for (let i = 0; i < 5; i++) {
                const input = shuffled(rules, rand);
                expect(sortByPrecedence(input).map((r) => r.id)).toEqual(expected);
                expect(winningRule(input)?.id).toBe(expected[0]);
            }
        }
    });
});

describe('sortByPrecedence and winningRule', () => {
    test('the winner is first and the input is not modified', () => {
        const a = rule('origin', 'invert', 1000);
        const b = rule('exact', 'invert', 500);
        const c = rule('pattern', 'exclude', 100);
        const input = [a, b, c];
        expect(sortByPrecedence(input)).toEqual([c, b, a]);
        expect(input).toEqual([a, b, c]);
        expect(winningRule(input)).toBe(c);
    });

    test('no rules, no winner', () => {
        expect(winningRule([])).toBeNull();
        expect(sortByPrecedence([])).toEqual([]);
    });
});
