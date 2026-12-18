import {defaultScopeFor, ruleMatchesUrl} from '../../../src/rules/scope';
import type {RuleScope} from '../../../src/rules/schema';

const m = (scope: RuleScope, url: string) => ruleMatchesUrl({scope}, url);

describe('origin', () => {
    const s: RuleScope = {kind: 'origin', value: 'https://example.com'};
    test('matches any path, query and fragment on the origin', () => {
        expect(m(s, 'https://example.com/')).toBe(true);
        expect(m(s, 'https://example.com/a/b?x=1#h')).toBe(true);
    });
    test('does not match other origins, schemes, subdomains or ports', () => {
        expect(m(s, 'https://other.com/')).toBe(false);
        expect(m(s, 'http://example.com/')).toBe(false);
        expect(m(s, 'https://www.example.com/')).toBe(false);
        expect(m(s, 'https://example.com:8443/')).toBe(false);
    });
    test('port is part of the origin', () => {
        const p: RuleScope = {kind: 'origin', value: 'http://localhost:3000'};
        expect(m(p, 'http://localhost:3000/x')).toBe(true);
        expect(m(p, 'http://localhost:4000/x')).toBe(false);
        expect(m(p, 'http://localhost/x')).toBe(false);
    });
});

describe('prefix', () => {
    const s: RuleScope = {kind: 'prefix', value: 'https://example.com/docs'};
    test('matches the prefix path and below, with or without trailing slash', () => {
        expect(m(s, 'https://example.com/docs')).toBe(true);
        expect(m(s, 'https://example.com/docs/')).toBe(true);
        expect(m(s, 'https://example.com/docs/a/b')).toBe(true);
        expect(m(s, 'https://example.com/docs?q=1')).toBe(true);
    });
    test('respects segment boundaries', () => {
        expect(m(s, 'https://example.com/docsx')).toBe(false);
        expect(m(s, 'https://example.com/doc')).toBe(false);
        expect(m(s, 'https://example.com/')).toBe(false);
    });
    test('trailing slash on the prefix value is equivalent', () => {
        expect(m({kind: 'prefix', value: 'https://example.com/docs/'}, 'https://example.com/docs')).toBe(true);
    });
    test('other origin and port do not match', () => {
        expect(m(s, 'https://other.com/docs')).toBe(false);
        expect(m(s, 'https://example.com:8443/docs')).toBe(false);
    });
});

describe('exact', () => {
    const s: RuleScope = {kind: 'exact', value: 'https://example.com/a/b'};
    test('matches same path, ignoring trailing slash, query and fragment by default', () => {
        expect(m(s, 'https://example.com/a/b')).toBe(true);
        expect(m(s, 'https://example.com/a/b/')).toBe(true);
        expect(m(s, 'https://example.com/a/b?x=1')).toBe(true);
        expect(m(s, 'https://example.com/a/b#frag')).toBe(true);
    });
    test('does not match other paths or origins', () => {
        expect(m(s, 'https://example.com/a')).toBe(false);
        expect(m(s, 'https://example.com/a/b/c')).toBe(false);
        expect(m(s, 'https://other.com/a/b')).toBe(false);
        expect(m(s, 'https://example.com:81/a/b')).toBe(false);
    });
    test('includeQuery requires the same query', () => {
        const q: RuleScope = {kind: 'exact', value: 'https://example.com/a/b?x=1', includeQuery: true};
        expect(m(q, 'https://example.com/a/b?x=1')).toBe(true);
        expect(m(q, 'https://example.com/a/b/?x=1')).toBe(true);
        expect(m(q, 'https://example.com/a/b?x=2')).toBe(false);
        expect(m(q, 'https://example.com/a/b')).toBe(false);
    });
    test('includeQuery false ignores the query', () => {
        const q: RuleScope = {kind: 'exact', value: 'https://example.com/a/b?x=1', includeQuery: false};
        expect(m(q, 'https://example.com/a/b?x=2')).toBe(true);
    });
});

describe('pattern', () => {
    test('* matches any run of characters', () => {
        const s: RuleScope = {kind: 'pattern', value: 'https://*.example.com/*'};
        expect(m(s, 'https://a.example.com/x?y=1')).toBe(true);
        expect(m(s, 'https://example.com/x')).toBe(false);
    });
    test('is anchored and other characters are literal', () => {
        const s: RuleScope = {kind: 'pattern', value: 'https://example.com/a.b'};
        expect(m(s, 'https://example.com/a.b')).toBe(true);
        expect(m(s, 'https://example.com/aXb')).toBe(false);
        expect(m(s, 'https://example.com/a.b/c')).toBe(false);
    });
    test('regex syntax is not interpreted', () => {
        expect(m({kind: 'pattern', value: 'https://example.com/(a|b)'}, 'https://example.com/a')).toBe(false);
    });
    test('fragment is ignored', () => {
        expect(m({kind: 'pattern', value: 'https://example.com/p'}, 'https://example.com/p#x')).toBe(true);
    });
});

test('unparsable URL never matches', () => {
    expect(m({kind: 'origin', value: 'https://example.com'}, 'not a url')).toBe(false);
});

describe('defaultScopeFor', () => {
    test('root path gives an origin scope', () => {
        expect(defaultScopeFor('https://example.com/')).toEqual({kind: 'origin', value: 'https://example.com'});
        expect(defaultScopeFor('https://example.com')).toEqual({kind: 'origin', value: 'https://example.com'});
        expect(defaultScopeFor('https://example.com/?q=1')).toEqual({kind: 'origin', value: 'https://example.com'});
    });
    test('first path segment gives a prefix scope', () => {
        expect(defaultScopeFor('https://example.com/docs/a/b?q=1#h')).toEqual({kind: 'prefix', value: 'https://example.com/docs'});
        expect(defaultScopeFor('https://example.com/docs')).toEqual({kind: 'prefix', value: 'https://example.com/docs'});
        expect(defaultScopeFor('https://example.com/docs/')).toEqual({kind: 'prefix', value: 'https://example.com/docs'});
    });
    test('keeps the port', () => {
        expect(defaultScopeFor('http://localhost:3000/app/x')).toEqual({kind: 'prefix', value: 'http://localhost:3000/app'});
    });
    test('returns null for non-http(s) or invalid URLs', () => {
        expect(defaultScopeFor('chrome://extensions')).toBeNull();
        expect(defaultScopeFor('nope')).toBeNull();
    });
    test('the default scope matches the page it came from', () => {
        for (const url of ['https://example.com/', 'https://example.com/docs/a?b=1']) {
            expect(m(defaultScopeFor(url)!, url)).toBe(true);
        }
    });
});

describe('pattern glob matcher', () => {
    const p = (value: string, url: string) => m({kind: 'pattern', value}, url);
    test('pathological pattern against a long URL returns quickly', () => {
        const url = `https://example.com/${'a'.repeat(10000)}`;
        const start = Date.now();
        expect(p('*a*a*a*a*a*a*a*a*b', url)).toBe(false);
        expect(Date.now() - start).toBeLessThan(50);
    });
    test('literal-only, leading, trailing and middle stars', () => {
        expect(p('https://example.com/a', 'https://example.com/a')).toBe(true);
        expect(p('https://example.com/a', 'https://example.com/ab')).toBe(false);
        expect(p('*example.com/a', 'https://example.com/a')).toBe(true);
        expect(p('https://example.com/*', 'https://example.com/')).toBe(true);
        expect(p('https://*/x/*/z', 'https://example.com/x/y/z')).toBe(true);
        expect(p('https://*/x/*/z', 'https://example.com/x/y/zz')).toBe(false);
    });
    test('consecutive stars collapse; lone star matches everything', () => {
        expect(p('https://example.com/**a', 'https://example.com/ba')).toBe(true);
        expect(p('*', 'https://example.com/anything')).toBe(true);
    });
    test('prefix and suffix may not overlap', () => {
        expect(p('https://a.com/x*x/y', 'https://a.com/x/y')).toBe(false);
        expect(p('https://a.com/x*/y', 'https://a.com/x/y')).toBe(true);
    });
    test('middle segments cannot consume the anchored suffix', () => {
        expect(p('https://a.com/*q*/z', 'https://a.com/q/z')).toBe(true);
        expect(p('https://a.com/*q*q/z', 'https://a.com/q/z')).toBe(false);
    });
});
