// Scope precedence between rules that target the same element (ARCHITECTURE.md section 5).
//
// 1. `exclude` beats every positive treatment, whatever either rule's scope. The design says it
//    wins "at equal or greater specificity"; a positive rule at lower specificity already loses
//    on scope, so in practice an exclude always wins.
// 2. Otherwise the more specific scope wins: exact > prefix > origin > pattern.
// 3. Within equal specificity, the later-created rule wins.
// 4. Equal `createdAt` (two rules saved in the same millisecond, or an import) is broken by id,
//    so the order is total and does not depend on the order rules were read from storage.
//
// Pure: no storage, no globals, no clock. Callers pass the rules that apply to one element.

import type {Rule, ScopeKind} from './schema';

export type PrecedenceFields = Pick<Rule, 'id' | 'scope' | 'treatment' | 'createdAt'>;

/** Higher is more specific. */
export const SCOPE_SPECIFICITY: Readonly<Record<ScopeKind, number>> = {
    exact: 3,
    prefix: 2,
    origin: 1,
    pattern: 0,
};

/**
 * Negative when `a` takes precedence over `b`, positive when `b` does, zero only for two rules
 * with the same id. Sorting with it puts the winning rule first.
 */
export function compareRulePrecedence(a: PrecedenceFields, b: PrecedenceFields): number {
    const aExclude = a.treatment === 'exclude' ? 1 : 0;
    const bExclude = b.treatment === 'exclude' ? 1 : 0;
    if (aExclude !== bExclude) {
        return bExclude - aExclude;
    }
    const specificity = SCOPE_SPECIFICITY[b.scope.kind] - SCOPE_SPECIFICITY[a.scope.kind];
    if (specificity !== 0) {
        return specificity;
    }
    if (a.createdAt !== b.createdAt) {
        return b.createdAt - a.createdAt;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The rules ordered winner first. Returns a new array; the input is not modified. */
export function sortByPrecedence<T extends PrecedenceFields>(rules: readonly T[]): T[] {
    return [...rules].sort(compareRulePrecedence);
}

/** The rule that takes effect, or null when there are none. */
export function winningRule<T extends PrecedenceFields>(rules: readonly T[]): T | null {
    let best: T | null = null;
    for (const rule of rules) {
        if (best === null || compareRulePrecedence(rule, best) < 0) {
            best = rule;
        }
    }
    return best;
}
