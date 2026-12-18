// When a stored rule applies (ADR 0011). Pure reads of the page: `querySelectorAll` only.

export type RuleOutcome = 'applied' | 'no-match' | 'over-match';
export type RuleStatusKind = RuleOutcome | 'invalid';

export interface RuleStatus {
    id: string;
    selector: string;
    status: RuleStatusKind;
    count: number;
}

/**
 * A rule applies only when its selector matches at least one element and no more than the
 * `expectedMatches` recorded when it was saved. There is no tolerance band: with more matches
 * than were saved the intended element cannot be told apart, so the rule is not applied.
 */
export function classifyMatches(count: number, expectedMatches: number): RuleOutcome {
    if (count < 1) {
        return 'no-match';
    }
    return count > expectedMatches ? 'over-match' : 'applied';
}

/** Number of elements `selector` matches in `root`, or null if the browser rejects it. */
export function countMatches(selector: string, root: ParentNode): number | null {
    try {
        return root.querySelectorAll(selector).length;
    } catch {
        return null;
    }
}
