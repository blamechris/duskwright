// Rule schema v1. Shape follows ARCHITECTURE.md section 5 plus a `version` field;
// divergences are listed in docs/adr/0009-rule-schema-v1.md.

export const RULE_SCHEMA_VERSION = 1;

export type ScopeKind = 'origin' | 'prefix' | 'exact' | 'pattern';
export type SelectorStrategy = 'id' | 'attr' | 'class' | 'structural';
export type Treatment = 'invert' | 'recolor' | 'background-only' | 'exclude';
export type RuleSource = 'user' | 'builtin' | 'imported';

export interface RuleScope {
    kind: ScopeKind;
    value: string;
    /** Only meaningful, and only accepted, for `exact`. */
    includeQuery?: boolean;
}

export interface SelectorMeta {
    /** 0-1, from the generation strategy that won. */
    confidence: number;
    strategy: SelectorStrategy;
    /** Sanity check on reapply. */
    expectedMatches: number;
}

export interface Rule {
    version: 1;
    id: string;
    scope: RuleScope;
    frameUrl?: string;
    selector: string;
    selectorMeta: SelectorMeta;
    treatment: Treatment;
    params?: Record<string, number>;
    enabled: boolean;
    createdAt: number;
    source: RuleSource;
}

export type ValidationResult = {ok: true; rule: Rule} | {ok: false; reason: string};

const SCOPE_KINDS: readonly string[] = ['origin', 'prefix', 'exact', 'pattern'];
const STRATEGIES: readonly string[] = ['id', 'attr', 'class', 'structural'];
const TREATMENTS: readonly string[] = ['invert', 'recolor', 'background-only', 'exclude'];
const SOURCES: readonly string[] = ['user', 'builtin', 'imported'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SELECTOR_LENGTH = 4096;

function fail(reason: string): ValidationResult {
    return {ok: false, reason};
}

function isRecord(x: unknown): x is Record<string, unknown> {
    return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function parseHttpUrl(value: string): URL | null {
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
    } catch (e) {
        return null;
    }
}

/**
 * Structural selector check, no DOM: non-empty, bounded, no control characters,
 * and brackets, parentheses and quotes are balanced. It does not prove the
 * selector parses as CSS.
 */
function selectorProblem(selector: string): string | null {
    if (selector.trim() === '') {
        return 'selector must be non-empty';
    }
    if (selector.length > MAX_SELECTOR_LENGTH) {
        return `selector longer than ${MAX_SELECTOR_LENGTH} characters`;
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(selector)) {
        return 'selector contains control characters';
    }
    const stack: string[] = [];
    const closers: Record<string, string> = {'(': ')', '[': ']'};
    let quote: string | null = null;
    for (let i = 0; i < selector.length; i++) {
        const c = selector[i];
        if (c === '\\') {
            i++;
        } else if (quote) {
            if (c === quote) {
                quote = null;
            }
        } else if (c === '"' || c === "'") {
            quote = c;
        } else if (c === '(' || c === '[') {
            stack.push(closers[c]);
        } else if (c === ')' || c === ']') {
            if (stack.pop() !== c) {
                return 'selector has unbalanced brackets';
            }
        }
    }
    if (quote || stack.length > 0) {
        return 'selector has unbalanced brackets or quotes';
    }
    return null;
}

const MAX_PATTERN_LENGTH = 2048;
/** A page that really has this many matches is not something the over-match check can guard. */
const MAX_EXPECTED_MATCHES = 1000;

/**
 * A pattern must pin the scheme and the host: lower-case `http(s)://`, then a fully literal host
 * (a dot, or localhost; no `@`) ending at a `/`. `*` in a glob also matches `/`, `?` and `@`, so any
 * wildcard in or before the host (`*`, `https://bank.example*`, `https://*.example.com/`) could
 * match another site and is refused; use the `origin` kind for a whole site.
 */
const PATTERN_HEAD_RE = /^https?:\/\/(?:[^/*?#\s@\\]+\.[^/*?#\s@\\]+|localhost)(?::\d+)?\//;

function scopeProblem(scope: Record<string, unknown>): string | null {
    const {kind, value, includeQuery} = scope;
    if (typeof kind !== 'string' || !SCOPE_KINDS.includes(kind)) {
        return 'scope.kind must be one of origin, prefix, exact, pattern';
    }
    if (typeof value !== 'string' || value === '') {
        return 'scope.value must be a non-empty string';
    }
    if (includeQuery !== undefined && (typeof includeQuery !== 'boolean' || kind !== 'exact')) {
        return 'scope.includeQuery must be a boolean and is only allowed for exact';
    }
    if (kind === 'pattern') {
        if (value.length > MAX_PATTERN_LENGTH) {
            return `scope.value for pattern must be at most ${MAX_PATTERN_LENGTH} characters`;
        }
        if (value.trim() === '') {
            return 'scope.value must be a non-empty string';
        }
        return PATTERN_HEAD_RE.test(value) ? null : 'scope.value for pattern must start with a literal http(s) scheme and host, followed by /';
    }
    const url = parseHttpUrl(value);
    if (!url) {
        return `scope.value for ${kind} must be an http(s) URL`;
    }
    if (kind === 'origin') {
        return value === url.origin ? null : 'scope.value for origin must be exactly an origin (scheme, host, optional port)';
    }
    if (kind === 'prefix') {
        if (url.search || url.hash || value.includes('?') || value.includes('#')) {
            return 'scope.value for prefix must not carry a query or fragment';
        }
        return value === url.origin + url.pathname ? null : 'scope.value for prefix must be origin plus path';
    }
    return null;
}

function paramsProblem(params: unknown): string | null {
    if (!isRecord(params)) {
        return 'params must be an object';
    }
    for (const [key, v] of Object.entries(params)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
            return `params.${key} must be a finite number`;
        }
    }
    return null;
}

/**
 * Validates an unknown value as a version 1 Rule. On success returns a copy
 * that contains only schema fields.
 */
export function validateRule(x: unknown): ValidationResult {
    if (!isRecord(x)) {
        return fail('rule must be an object');
    }
    if (x.version !== RULE_SCHEMA_VERSION) {
        return fail(`version must be ${RULE_SCHEMA_VERSION}`);
    }
    if (typeof x.id !== 'string' || !UUID_RE.test(x.id)) {
        return fail('id must be a uuid');
    }
    if (!isRecord(x.scope)) {
        return fail('scope must be an object');
    }
    const scopeIssue = scopeProblem(x.scope);
    if (scopeIssue) {
        return fail(scopeIssue);
    }
    if (x.frameUrl !== undefined && (typeof x.frameUrl !== 'string' || !parseHttpUrl(x.frameUrl))) {
        return fail('frameUrl must be an http(s) URL');
    }
    if (typeof x.selector !== 'string') {
        return fail('selector must be a string');
    }
    const selectorIssue = selectorProblem(x.selector);
    if (selectorIssue) {
        return fail(selectorIssue);
    }
    const meta = x.selectorMeta;
    if (!isRecord(meta)) {
        return fail('selectorMeta must be an object');
    }
    if (typeof meta.confidence !== 'number' || !Number.isFinite(meta.confidence) || meta.confidence < 0 || meta.confidence > 1) {
        return fail('selectorMeta.confidence must be a number from 0 to 1');
    }
    if (typeof meta.strategy !== 'string' || !STRATEGIES.includes(meta.strategy)) {
        return fail('selectorMeta.strategy must be one of id, attr, class, structural');
    }
    if (typeof meta.expectedMatches !== 'number' || !Number.isInteger(meta.expectedMatches) || meta.expectedMatches < 1) {
        return fail('selectorMeta.expectedMatches must be an integer of at least 1');
    }
    if (meta.expectedMatches > MAX_EXPECTED_MATCHES) {
        return fail(`selectorMeta.expectedMatches must be at most ${MAX_EXPECTED_MATCHES}`);
    }
    if (typeof x.treatment !== 'string' || !TREATMENTS.includes(x.treatment)) {
        return fail('treatment must be one of invert, recolor, background-only, exclude');
    }
    if (x.params !== undefined) {
        const paramsIssue = paramsProblem(x.params);
        if (paramsIssue) {
            return fail(paramsIssue);
        }
    }
    if (typeof x.enabled !== 'boolean') {
        return fail('enabled must be a boolean');
    }
    if (typeof x.createdAt !== 'number' || !Number.isFinite(x.createdAt)) {
        return fail('createdAt must be a finite number');
    }
    if (typeof x.source !== 'string' || !SOURCES.includes(x.source)) {
        return fail('source must be one of user, builtin, imported');
    }

    const scope = x.scope as unknown as RuleScope;
    const rule: Rule = {
        version: 1,
        id: x.id,
        scope: scope.includeQuery === undefined ? {kind: scope.kind, value: scope.value} : {kind: scope.kind, value: scope.value, includeQuery: scope.includeQuery},
        selector: x.selector,
        selectorMeta: {
            confidence: meta.confidence,
            strategy: meta.strategy as SelectorStrategy,
            expectedMatches: meta.expectedMatches,
        },
        treatment: x.treatment as Treatment,
        enabled: x.enabled,
        createdAt: x.createdAt,
        source: x.source as RuleSource,
    };
    if (x.frameUrl !== undefined) {
        rule.frameUrl = x.frameUrl as string;
    }
    if (x.params !== undefined) {
        rule.params = {...(x.params as Record<string, number>)};
    }
    return {ok: true, rule};
}

/**
 * Entry point for turning a stored record into a current-version Rule.
 * Only version 1 exists, so this validates version 1 and rejects every other
 * version; a migration runner extends it by adding cases before validation.
 */
export function migrate(record: unknown): ValidationResult {
    if (!isRecord(record) || record.version !== RULE_SCHEMA_VERSION) {
        return fail(`unsupported rule version: ${isRecord(record) ? String(record.version) : 'not an object'}`);
    }
    return validateRule(record);
}
