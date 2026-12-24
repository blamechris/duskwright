import {migrate, validateRule} from '../../../src/rules/schema';

const ID = '3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b';

function valid(): Record<string, any> {
    return {
        version: 1,
        id: ID,
        scope: {kind: 'origin', value: 'https://example.com'},
        selector: 'div#main > .card',
        selectorMeta: {confidence: 0.8, strategy: 'id', expectedMatches: 1},
        treatment: 'invert',
        enabled: true,
        createdAt: 1700000000000,
        source: 'user',
    };
}

function withChange(change: (r: Record<string, any>) => void) {
    const r = valid();
    change(r);
    return validateRule(r);
}

test('a valid rule round-trips and unknown fields are dropped', () => {
    const r = valid();
    r.extra = 'x';
    const result = validateRule(r);
    expect(result.ok).toBe(true);
    expect(result.ok && result.rule).toEqual(valid());
});

test('optional fields are accepted', () => {
    const result = withChange((r) => {
        r.frameUrl = 'https://frame.example.com/embed';
        r.params = {brightness: 90, contrast: 100.5};
        r.scope = {kind: 'exact', value: 'https://example.com/a', includeQuery: true};
    });
    expect(result.ok).toBe(true);
});

test.each([
    ['not an object', null],
    ['array', []],
    ['string', 'rule'],
])('rejects %s', (_n, x) => {
    expect(validateRule(x).ok).toBe(false);
});

test.each([
    ['missing version', (r: any) => delete r.version],
    ['version 2', (r: any) => (r.version = 2)],
    ['version string', (r: any) => (r.version = '1')],
    ['id missing', (r: any) => delete r.id],
    ['id not a uuid', (r: any) => (r.id = 'abc')],
    ['id with key-unsafe chars', (r: any) => (r.id = '../../x')],
    ['id number', (r: any) => (r.id = 5)],
    ['scope missing', (r: any) => delete r.scope],
    ['scope kind unknown', (r: any) => (r.scope.kind = 'regex')],
    ['scope value empty', (r: any) => (r.scope.value = '')],
    ['scope value not string', (r: any) => (r.scope.value = 5)],
    ['origin with path', (r: any) => (r.scope = {kind: 'origin', value: 'https://example.com/a'})],
    ['origin with trailing slash', (r: any) => (r.scope = {kind: 'origin', value: 'https://example.com/'})],
    ['origin not a URL', (r: any) => (r.scope = {kind: 'origin', value: 'example.com'})],
    ['origin non-http', (r: any) => (r.scope = {kind: 'origin', value: 'ftp://example.com'})],
    ['prefix not a URL', (r: any) => (r.scope = {kind: 'prefix', value: '/docs'})],
    ['prefix with query', (r: any) => (r.scope = {kind: 'prefix', value: 'https://example.com/docs?a=1'})],
    ['prefix with fragment', (r: any) => (r.scope = {kind: 'prefix', value: 'https://example.com/docs#a'})],
    ['exact not a URL', (r: any) => (r.scope = {kind: 'exact', value: 'nope'})],
    ['pattern bare star', (r: any) => (r.scope = {kind: 'pattern', value: '*'})],
    ['pattern host not closed by a slash', (r: any) => (r.scope = {kind: 'pattern', value: 'https://bank.example*'})],
    ['pattern wildcard scheme', (r: any) => (r.scope = {kind: 'pattern', value: '*://*.example.com/*'})],
    ['pattern wildcard subdomain', (r: any) => (r.scope = {kind: 'pattern', value: 'https://*.example.com/*'})],
    ['pattern userinfo', (r: any) => (r.scope = {kind: 'pattern', value: 'https://a.com@evil.com/*'})],
    ['pattern upper-case scheme', (r: any) => (r.scope = {kind: 'pattern', value: 'HTTPS://example.com/*'})],
    ['pattern host with wildcard inside', (r: any) => (r.scope = {kind: 'pattern', value: 'https://a*b.example.com/'})],
    ['expectedMatches above the cap', (r: any) => (r.selectorMeta.expectedMatches = 1001)],
    ['pattern whitespace only', (r: any) => (r.scope = {kind: 'pattern', value: '   '})],
    ['includeQuery on origin', (r: any) => (r.scope.includeQuery = true)],
    ['includeQuery not boolean', (r: any) => (r.scope = {kind: 'exact', value: 'https://example.com/a', includeQuery: 'yes'})],
    ['frameUrl not a URL', (r: any) => (r.frameUrl = 'frame')],
    ['frameUrl not a string', (r: any) => (r.frameUrl = 3)],
    ['selector missing', (r: any) => delete r.selector],
    ['selector empty', (r: any) => (r.selector = '')],
    ['selector blank', (r: any) => (r.selector = '  ')],
    ['selector not string', (r: any) => (r.selector = 1)],
    ['selector unbalanced bracket', (r: any) => (r.selector = 'a[href')],
    ['selector unbalanced paren', (r: any) => (r.selector = 'a:not(.b')],
    ['selector mismatched', (r: any) => (r.selector = 'a[href)')],
    ['selector unterminated quote', (r: any) => (r.selector = 'a[title="x]')],
    ['selector control char', (r: any) => (r.selector = 'a\u0000b')],
    ['selector too long', (r: any) => (r.selector = 'a'.repeat(5000))],
    ['selectorMeta missing', (r: any) => delete r.selectorMeta],
    ['confidence below 0', (r: any) => (r.selectorMeta.confidence = -0.1)],
    ['confidence above 1', (r: any) => (r.selectorMeta.confidence = 1.1)],
    ['confidence NaN', (r: any) => (r.selectorMeta.confidence = NaN)],
    ['confidence string', (r: any) => (r.selectorMeta.confidence = '0.5')],
    ['strategy unknown', (r: any) => (r.selectorMeta.strategy = 'xpath')],
    ['expectedMatches 0', (r: any) => (r.selectorMeta.expectedMatches = 0)],
    ['expectedMatches fractional', (r: any) => (r.selectorMeta.expectedMatches = 1.5)],
    ['expectedMatches missing', (r: any) => delete r.selectorMeta.expectedMatches],
    ['treatment unknown', (r: any) => (r.treatment = 'blur')],
    ['treatment missing', (r: any) => delete r.treatment],
    ['params not an object', (r: any) => (r.params = [1])],
    ['params non-numeric value', (r: any) => (r.params = {brightness: '90'})],
    ['params NaN', (r: any) => (r.params = {brightness: NaN})],
    ['params Infinity', (r: any) => (r.params = {brightness: Infinity})],
    ['enabled not boolean', (r: any) => (r.enabled = 1)],
    ['enabled missing', (r: any) => delete r.enabled],
    ['createdAt NaN', (r: any) => (r.createdAt = NaN)],
    ['createdAt Infinity', (r: any) => (r.createdAt = Infinity)],
    ['createdAt string', (r: any) => (r.createdAt = '1')],
    ['source unknown', (r: any) => (r.source = 'robot')],
    ['source missing', (r: any) => delete r.source],
])('rejects: %s', (_name, change) => {
    const result = withChange(change);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toBeTruthy();
});

test.each([
    ['confidence 0', (r: any) => (r.selectorMeta.confidence = 0)],
    ['confidence 1', (r: any) => (r.selectorMeta.confidence = 1)],
    ['strategy attr', (r: any) => (r.selectorMeta.strategy = 'attr')],
    ['strategy class', (r: any) => (r.selectorMeta.strategy = 'class')],
    ['strategy structural', (r: any) => (r.selectorMeta.strategy = 'structural')],
    ['treatment recolor', (r: any) => (r.treatment = 'recolor')],
    ['treatment background-only', (r: any) => (r.treatment = 'background-only')],
    ['treatment exclude', (r: any) => (r.treatment = 'exclude')],
    ['source builtin', (r: any) => (r.source = 'builtin')],
    ['source imported', (r: any) => (r.source = 'imported')],
    ['enabled false', (r: any) => (r.enabled = false)],
    ['prefix scope', (r: any) => (r.scope = {kind: 'prefix', value: 'https://example.com:8443/docs'})],
    ['pattern scope', (r: any) => (r.scope = {kind: 'pattern', value: 'https://example.com/app/*'})],
    ['pattern scope, exact host and port', (r: any) => (r.scope = {kind: 'pattern', value: 'http://localhost:8080/app/*'})],
    ['expectedMatches at the cap', (r: any) => (r.selectorMeta.expectedMatches = 1000)],
    ['selector with quoted bracket', (r: any) => (r.selector = 'a[title="]"]')],
    ['empty params', (r: any) => (r.params = {})],
])('accepts: %s', (_name, change) => {
    expect(withChange(change).ok).toBe(true);
});

describe('migrate', () => {
    test('accepts version 1', () => {
        expect(migrate(valid()).ok).toBe(true);
    });

    test.each([0, 2, '1', undefined, null])('rejects version %p', (v) => {
        const r = valid();
        r.version = v;
        expect(migrate(r).ok).toBe(false);
    });

    test('rejects non-objects and still validates version 1 records', () => {
        expect(migrate('x').ok).toBe(false);
        expect(migrate(null).ok).toBe(false);
        const r = valid();
        r.selector = '';
        expect(migrate(r).ok).toBe(false);
    });
});
