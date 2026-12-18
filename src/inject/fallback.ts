import {acquireBaseSlots, hasFallback, registerFallback} from '../purity/owned-sheet';

import {wasEnabledForHost} from './cache';

declare const __FIREFOX_MV2__: boolean;

if (
    document.documentElement instanceof HTMLHtmlElement &&
    matchMedia('(prefers-color-scheme: dark)').matches &&
    wasEnabledForHost() !== false &&
    !hasFallback() &&
    !document.querySelector('.darkreader') &&
    !(__FIREFOX_MV2__ && window !== top)
) {
    const css = [
        'html, body, body :not(iframe) {',
        '    background-color: #181a1b !important;',
        '    border-color: #776e62 !important;',
        '    color: #e8e6e3 !important;',
        '}',
        'html, body {',
        '    opacity: 1 !important;',
        '    transition: none !important;',
        '}',
        // MS Learn High Contrast issue
        // https://github.com/darkreader/darkreader/issues/3618
        'div[style*="background-color: rgb(135, 135, 135)"] {',
        '    background-color: #878787 !important;',
        '}',
    ].join('\n');
    // ADR 0008 D-D: the fallback lives in the owned document sheet, not in a node of ours. The
    // engine, in the other content script, finds the handle on the shared isolated-world window.
    const fallback = acquireBaseSlots(document);
    fallback.textContent = css;
    registerFallback(fallback);
}

if (__FIREFOX_MV2__ && (location.host === 'teams.live.com' || location.host === 'teams.microsoft.com')) {
    // Microsoft Teams calls sheet.cssRules on extension styles and that
    // causes "Not allowed to access cross-origin stylesheet" in Firefox
    (() => {
        const descriptor = Object.getOwnPropertyDescriptor(CSSStyleSheet.prototype, 'cssRules')!;
        Object.defineProperty(CSSStyleSheet.prototype, 'cssRules', {
            ...descriptor,
            get: function () {
                if (this.ownerNode?.classList?.contains('darkreader')) {
                    return [];
                }
                return descriptor.get!.call(this) as CSSStyleSheet[];
            },
        });
    })();
}
