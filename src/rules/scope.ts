// Pure URL-to-scope matching. No chrome.* access.
import type {Rule, RuleScope} from './schema';

function stripTrailingSlash(path: string): string {
    return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/** Linear-time glob match: `*` matches any run of characters, everything else is literal. */
function globMatches(glob: string, text: string): boolean {
    const parts = glob.split('*');
    if (parts.length === 1) {
        return text === glob;
    }
    const first = parts[0];
    const last = parts[parts.length - 1];
    if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) {
        return false;
    }
    let pos = first.length;
    const end = text.length - last.length;
    for (let i = 1; i < parts.length - 1; i++) {
        const part = parts[i];
        if (part === '') {
            continue;
        }
        const found = text.indexOf(part, pos);
        if (found === -1 || found + part.length > end) {
            return false;
        }
        pos = found + part.length;
    }
    return true;
}

/**
 * Whether `url` falls in the rule's scope. Fragments never take part in matching.
 *
 * - origin: same scheme, host and port.
 * - prefix: same origin and the path equals the prefix path or lies below it on
 *   a segment boundary (`/docs` matches `/docs` and `/docs/a`, not `/docsx`).
 * - exact: same origin and path (a trailing slash is ignored); the query must
 *   also be equal only when `includeQuery` is true.
 * - pattern: glob over the URL without its fragment, where `*` matches any run
 *   of characters and everything else is literal. Regex patterns are not supported.
 *
 * Returns false for an unparsable `url`.
 */
export function ruleMatchesUrl(rule: Pick<Rule, 'scope'>, url: string): boolean {
    let target: URL;
    try {
        target = new URL(url);
    } catch (e) {
        return false;
    }
    const {kind, value, includeQuery} = rule.scope;
    if (kind === 'pattern') {
        return globMatches(value, target.href.split('#')[0]);
    }
    let scoped: URL;
    try {
        scoped = new URL(value);
    } catch (e) {
        return false;
    }
    if (target.origin !== scoped.origin || target.origin === 'null') {
        return false;
    }
    if (kind === 'origin') {
        return true;
    }
    const targetPath = stripTrailingSlash(target.pathname);
    const scopedPath = stripTrailingSlash(scoped.pathname);
    if (kind === 'prefix') {
        return scopedPath === '/' || targetPath === scopedPath || targetPath.startsWith(`${scopedPath}/`);
    }
    if (targetPath !== scopedPath) {
        return false;
    }
    return includeQuery === true ? target.search === scoped.search : true;
}

/**
 * Default scope offered for a page: origin plus the first path segment as a
 * prefix; a root path gives an origin scope. Returns null if `url` is not an
 * http(s) URL.
 */
export function defaultScopeFor(url: string): RuleScope | null {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch (e) {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    const first = parsed.pathname.split('/').filter(Boolean)[0];
    return first === undefined ? {kind: 'origin', value: parsed.origin} : {kind: 'prefix', value: `${parsed.origin}/${first}`};
}
