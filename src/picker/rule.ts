// Turn a picked element's generated selector into a stored v1 rule.

import {RULE_SCHEMA_VERSION, validateRule} from '../rules/schema';
import type {Rule} from '../rules/schema';
import {defaultScopeFor} from '../rules/scope';

import type {GeneratedSelector} from './selector';

/**
 * Build and validate a rule for a generated selector. Returns null when the selector is not
 * unique (`expectedMatches !== 1`), the URL has no default scope, or validation fails.
 */
export function buildPickedRule(generated: GeneratedSelector, url: string, id: string, now: number): Rule | null {
    if (generated.expectedMatches !== 1) {
        return null;
    }
    const scope = defaultScopeFor(url);
    if (!scope) {
        return null;
    }
    const result = validateRule({
        version: RULE_SCHEMA_VERSION,
        id,
        scope,
        selector: generated.selector,
        selectorMeta: {
            confidence: generated.confidence,
            strategy: generated.strategy,
            expectedMatches: generated.expectedMatches,
        },
        treatment: 'invert',
        enabled: true,
        createdAt: now,
        source: 'user',
    });
    return result.ok ? result.rule : null;
}
