import {generateRuleId} from '../../../src/picker/rule-id';
import {validateRule} from '../../../src/rules/schema';

describe('generateRuleId', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    afterEach(() => {
        if (original) {
            Object.defineProperty(globalThis, 'crypto', original);
        }
    });

    it('produces a v4 uuid the rule schema accepts', () => {
        const id = generateRuleId();
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(generateRuleId()).not.toBe(id);
    });

    it('works where randomUUID is missing, as on a plain http page', () => {
        const real = globalThis.crypto;
        Object.defineProperty(globalThis, 'crypto', {
            configurable: true,
            value: {getRandomValues: <T extends ArrayBufferView>(a: T) => real.getRandomValues(a as any) as T},
        });
        const id = generateRuleId();
        const result = validateRule({
            version: 1, id, scope: {kind: 'origin', value: 'http://intranet.example'}, selector: '#a',
            selectorMeta: {confidence: 1, strategy: 'id', expectedMatches: 1}, treatment: 'invert',
            enabled: true, createdAt: 1, source: 'user',
        });
        expect(result.ok).toBe(true);
    });
});
