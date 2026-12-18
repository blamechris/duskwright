// ADR 0008 D-C. Split a stylesheet's declarations by importance.
//
// The fallback, user-agent and text styles used to sit at the START of <head>, so every page
// rule beat them. Adopted sheets sort after every document sheet, so unlayered they would beat
// page rules the engine did not override (a declaration the engine refuses, such as
// `mark{color:Mark}`, emits no override, and our `mark{color:…}` would win). Their NORMAL declarations therefore go into `@layer duskwright-base`,
// where every unlayered page declaration beats them. `!important` inside a layer would beat
// unlayered `!important`, including our own sync overrides, so those declarations are split out
// into an unlayered copy of the same rule that the owned sheet orders before the sync slots.

export interface SplitCSS {
    /** Declarations without `!important`. Goes in the layered base slot. */
    normal: string;
    /** `!important` declarations. Goes in the unlayered base slot. */
    important: string;
}

function splitStyleRule(rule: CSSStyleRule): SplitCSS {
    const style = rule.style;
    // A shorthand that contains `var()` is reported as longhands whose values read back empty, so
    // rebuilding the rule from them would write `margin-top: !important`. Such a rule is kept
    // whole in the layered half: its normal declarations then lose to page rules as intended,
    // and its `!important` declarations lose the unlayered-important comparison against the
    // sync overrides that the split exists to win.
    for (let i = 0; i < style.length; i++) {
        if (style.getPropertyValue(style[i]) === '') {
            return {normal: rule.cssText, important: ''};
        }
    }
    const normal: string[] = [];
    const important: string[] = [];
    for (let i = 0; i < style.length; i++) {
        const name = style[i];
        const declaration = `${name}: ${style.getPropertyValue(name)}`;
        if (style.getPropertyPriority(name) === 'important') {
            important.push(`${declaration} !important;`);
        } else {
            normal.push(`${declaration};`);
        }
    }
    if (important.length === 0) {
        return {normal: rule.cssText, important: ''};
    }
    if (normal.length === 0) {
        return {normal: '', important: rule.cssText};
    }
    return {
        normal: `${rule.selectorText} { ${normal.join(' ')} }`,
        important: `${rule.selectorText} { ${important.join(' ')} }`,
    };
}

function splitRule(rule: CSSRule): SplitCSS {
    if (rule instanceof CSSStyleRule) {
        // A nested rule inside a style rule cannot be split by declaration; keep it whole.
        if (rule.cssRules && rule.cssRules.length > 0) {
            return {normal: rule.cssText, important: ''};
        }
        return splitStyleRule(rule);
    }
    if (rule instanceof CSSMediaRule || rule instanceof CSSSupportsRule) {
        const prelude = rule instanceof CSSMediaRule ?
            `@media ${rule.media.mediaText}` :
            `@supports ${rule.conditionText}`;
        const inner = splitRules(rule.cssRules);
        return {
            normal: inner.normal ? `${prelude} {\n${inner.normal}\n}` : '',
            important: inner.important ? `${prelude} {\n${inner.important}\n}` : '',
        };
    }
    if (typeof CSSLayerBlockRule !== 'undefined' && rule instanceof CSSLayerBlockRule) {
        // The user-agent style wraps itself in an anonymous layer. Its normal half stays layered;
        // its important half is lifted out, because `!important` inside any layer would beat the
        // unlayered `!important` of our sync overrides.
        const inner = splitRules(rule.cssRules);
        return {
            normal: inner.normal ? `@layer ${rule.name} {\n${inner.normal}\n}` : '',
            important: inner.important,
        };
    }
    // `@font-face`, `@keyframes` and the rest have no importance to split. `@container` and
    // `@scope` also land here: they are kept whole in the layered half, so any `!important` inside
    // them cascades as layered important.
    return {normal: rule.cssText, important: ''};
}

export function splitRules(rules: CSSRuleList): SplitCSS {
    const normal: string[] = [];
    const important: string[] = [];
    for (let i = 0; i < rules.length; i++) {
        const part = splitRule(rules[i]);
        part.normal && normal.push(part.normal);
        part.important && important.push(part.important);
    }
    return {normal: normal.join('\n'), important: important.join('\n')};
}
