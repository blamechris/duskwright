import type {Theme, DynamicThemeFix} from '../../definitions';
import {getCSSFilterValue} from '../../generators/css-filter';
import {createTextStyle} from '../../generators/text-style';
import {forEach, push, toArray} from '../../utils/array';
import {clearColorCache, getSRGBLightness, parseColorWithCache} from '../../utils/color';
import {clamp} from '../../utils/math';
import {isFirefox} from '../../utils/platform';
import {throttle} from '../../utils/throttle';
import {generateUID} from '../../utils/uid';
import {parsedURLCache} from '../../utils/url';
import {setDocumentVisibilityListener, documentIsVisible, removeDocumentVisibilityListener} from '../../utils/visibility';
import {iterateShadowHosts, isDOMReady, removeDOMReadyListener, cleanReadyStateCompleteListeners, addDOMReadyListener, setIsDOMReady} from '../utils/dom';
import {logInfo, logWarn} from '../utils/log';

import type {AdoptedStyleSheetManager} from './adopted-style-manger';
import {createAdoptedStyleSheetOverride, canHaveAdoptedStyleSheets} from './adopted-style-manger';
import {combineFixes, findRelevantFix} from './fixes';
import {overrideInlineStyle, getInlineOverrideStyle, attachInlineStyleSheet, detachInlineStyleSheet, commitInlineStyles, inlineStyleStats, resetInlineStyleRules, watchForInlineStyles, stopWatchingForInlineStyles, INLINE_STYLE_SELECTOR} from './inline-style';
import {changeMetaThemeColorWhenAvailable, restoreMetaThemeColor} from './meta-theme-color';
import {modifyBackgroundColor, modifyBorderColor, modifyForegroundColor} from './modify-colors';
import {getModifiedUserAgentStyle, getModifiedFallbackStyle, cleanModificationCache, getSelectionColor, setFilterSelectorHandler} from './modify-css';
import {clearColorPalette, getColorPalette, registerVariablesSheet, releaseVariablesSheet} from './palette';
import {filterSelectors, cleanFilterSelectors, addFilterSelector} from './selectors';
import type {StyleElement, StyleManager} from './style-manager';
import {manageStyle, getManageableStyles, cleanLoadingLinks, setIgnoredCSSURLs} from './style-manager';
import {acquireBaseSlots, acquireTextSlot, isOwnedSheet, releaseOwnedSheets, removeFallback, SLOT_BAND} from '../../purity/owned-sheet';
import type {OwnedRoot, TextSlot} from '../../purity/owned-sheet';
import {rewriteCatalogMarkers} from '../../purity/catalog-markers';
import {resolveSchemeSelectors} from '../../purity/scheme-selectors';
import {variablesStore} from './variables';
import {watchForStyleChanges, stopWatchingForStyleChanges} from './watch';

export {createFallbackFactory} from './modify-css';

declare const __TEST__: boolean;
declare const __CHROMIUM_MV3__: boolean;
const INSTANCE_ID = generateUID();
const styleManagers = new Map<StyleElement, StyleManager>();
const adoptedStyleManagers: AdoptedStyleSheetManager[] = [];
let theme: Theme | null = null;
let fixes: DynamicThemeFix | null = null;
let isIFrame: boolean | null = null;
let ignoredImageAnalysisSelectors: string[] = [];
let ignoredInlineSelectors: string[] = [];

// Every static style is a slot of the owned sheet for its root (ADR 0008), never a node.
let staticStyleMap = new WeakMap<OwnedRoot, Map<string, TextSlot>>();

const BASE_STYLES = ['darkreader--fallback', 'darkreader--user-agent', 'darkreader--text'];
const STATIC_BANDS: {[className: string]: number} = {
    'darkreader--invert': SLOT_BAND.INVERT,
    'darkreader--inline': SLOT_BAND.INLINE,
    'darkreader--variables': SLOT_BAND.VARIABLES,
    'darkreader--root-vars': SLOT_BAND.ROOT_VARS,
    'darkreader--override': SLOT_BAND.OVERRIDE,
};

function createOrUpdateStyle(className: string, root: OwnedRoot = document): TextSlot {
    let classMap = staticStyleMap.get(root);
    if (!classMap) {
        classMap = new Map();
        staticStyleMap.set(root, classMap);
    }
    let slot = classMap.get(className);
    if (!slot) {
        slot = BASE_STYLES.includes(className) ?
            acquireBaseSlots(root, className) :
            acquireTextSlot(root, {band: STATIC_BANDS[className], label: className});
        classMap.set(className, slot);
    }
    return slot;
}

const scheduleInversionStyleUpdate = throttle(() => {
    const invertStyle = staticStyleMap.get(document)?.get('darkreader--invert');
    if (invertStyle) {
        setInversionStyleValue(invertStyle);
    }
    shadowRootsWithOverrides.forEach((root) => {
        const shadowInvertStyle = staticStyleMap.get(root)?.get('darkreader--invert');
        if (shadowInvertStyle) {
            setInversionStyleValue(shadowInvertStyle);
        }
    });
});

setFilterSelectorHandler((selector, type) => {
    const changed = addFilterSelector(selector, type);
    if (changed) {
        scheduleInversionStyleUpdate();
    }
});

function setInversionStyleValue(invertStyle: TextSlot) {
    if (!theme) {
        return;
    }

    const rules: string[] = [];

    const appendRule = (selectors: string[], filter: string | null) => {
        if (!filter || selectors.length === 0) {
            return;
        }
        rules.push([
            `${selectors.join(', ')} {`,
            `    filter: ${filter} !important;`,
            '}',
        ].join('\n'));
    };

    const appendCounterInversion = (selectors: string[]) => {
        if (theme!.mode === 0 || selectors.length === 0) {
            return;
        }
        rules.push([
            `${selectors.join(', ')} {`,
            `    color: black !important;`,
            '}',
            `${selectors.map((s) => `${s} > *`).join(', ')} {`,
            `    filter: invert(100%) hue-rotate(180deg) !important;`,
            '}',
        ].join('\n'));
    };

    const appendInversionCancellation = (selectors: string[]) => {
        if (theme!.mode === 0 || selectors.length === 0) {
            return;
        }
        rules.push([
            `${selectors.join(', ')} {`,
            `    filter: none !important;`,
            `    color: var(--darkreader-neutral-text) !important;`,
            '}',
            `${selectors.map((s) => `${s} > *`).join(', ')} {`,
            `    filter: none !important;`,
            '}',
        ].join('\n'));
    };

    if ((fixes && Array.isArray(fixes.invert) && fixes.invert.length > 0) || filterSelectors.invert.size > 0) {
        const extraInversionSelectors = [...filterSelectors.invert];
        const invertSelectors = [...(fixes?.invert ?? []), ...extraInversionSelectors];
        const invertFilter = getCSSFilterValue({
            ...theme,
            contrast: theme.mode === 0 ? theme.contrast : clamp(theme.contrast - 10, 0, 100),
        });
        appendRule(invertSelectors, invertFilter);
        appendCounterInversion(extraInversionSelectors);
        if (filterSelectors.none.size > 0) {
            const noneSelectors = [...filterSelectors.none];
            appendInversionCancellation(noneSelectors);
            if (theme.mode === 1) {
                const invertedChildSelectors: string[] = [];
                noneSelectors.forEach((parent) => {
                    extraInversionSelectors.forEach((child) => invertedChildSelectors.push(`${parent} > ${child}`));
                });
                appendRule(invertedChildSelectors, invertFilter);
            }
        }
    }
    if (filterSelectors.dim.size > 0) {
        appendRule([...filterSelectors.dim], getCSSFilterValue({
            ...theme,
            brightness: clamp(theme.brightness - 10, 5, 200),
            sepia: clamp(theme.sepia + 10, 0, 100),
        }));
    }

    invertStyle.textContent = rules.join('\n');
}

function createStaticStyleOverrides() {
    const fallbackStyle = createOrUpdateStyle('darkreader--fallback', document);
    fallbackStyle.textContent = getModifiedFallbackStyle(theme!, {strict: true});
    // The early fallback (fallback.ts) has done its job now that the engine has its own.
    removeFallback();

    const userAgentStyle = createOrUpdateStyle('darkreader--user-agent');
    userAgentStyle.textContent = getModifiedUserAgentStyle(theme!, isIFrame!, theme!.styleSystemControls);

    const textStyle = createOrUpdateStyle('darkreader--text');
    if (theme!.useFont || theme!.textStroke > 0) {
        textStyle.textContent = createTextStyle(theme!);
    } else {
        textStyle.textContent = '';
    }

    const invertStyle = createOrUpdateStyle('darkreader--invert');
    setInversionStyleValue(invertStyle);

    const inlineStyle = createOrUpdateStyle('darkreader--inline');
    inlineStyle.textContent = getInlineOverrideStyle();
    // The inline sheet is no longer static: it holds one rule per distinct inline declaration
    // and is refilled as elements are discovered. See ADR 0004.
    attachInlineStyleSheet(inlineStyle);

    const variableStyle = createOrUpdateStyle('darkreader--variables');
    const selectionColors = theme?.selectionColor ? getSelectionColor(theme) : null;
    const neutralBackgroundColor = modifyBackgroundColor(parseColorWithCache('#ffffff')!, theme!);
    const neutralTextColor = modifyForegroundColor(parseColorWithCache('#000000')!, theme!);
    variableStyle.textContent = [
        `:root {`,
        `   --darkreader-neutral-background: ${neutralBackgroundColor};`,
        `   --darkreader-neutral-text: ${neutralTextColor};`,
        `   --darkreader-selection-background: ${selectionColors?.backgroundColorSelection ?? 'initial'};`,
        `   --darkreader-selection-text: ${selectionColors?.foregroundColorSelection ?? 'initial'};`,
        `}`,
    ].join('\n');
    registerVariablesSheet(variableStyle.builder!);

    createOrUpdateStyle('darkreader--root-vars');

    const enableStyleSheetsProxy = !(fixes && fixes.disableStyleSheetsProxy);
    const enableCustomElementRegistryProxy = !(fixes && fixes.disableCustomElementRegistryProxy);
    document.dispatchEvent(new CustomEvent('__darkreader__cleanUp'));
    if (__CHROMIUM_MV3__) {
        // Notify the dedicated injector of the data.
        document.dispatchEvent(new CustomEvent('__darkreader__stylesheetProxy__arg', {detail: {enableStyleSheetsProxy, enableCustomElementRegistryProxy}}));
    }
    // Builds that are not MV3 used to inject the proxy through a `<script>` inserted into the
    // page's <head>. That is a node insertion, so those builds now run without the proxy.

    const overrideStyle = createOrUpdateStyle('darkreader--override');
    overrideStyle.textContent = fixes && fixes.css ? replaceCSSTemplates(fixes.css) : '';
}

const shadowRootsWithOverrides = new Set<ShadowRoot>();

function createShadowStaticStyleOverrides(root: ShadowRoot) {
    const inlineStyle = createOrUpdateStyle('darkreader--inline', root);
    inlineStyle.textContent = getInlineOverrideStyle();
    // A shadow root needs its own copy: an attribute selector in the document sheet does not
    // reach into it.
    attachInlineStyleSheet(inlineStyle);
    const overrideStyle = createOrUpdateStyle('darkreader--override', root);
    overrideStyle.textContent = fixes && fixes.css ? replaceCSSTemplates(fixes.css) : '';

    const invertStyle = createOrUpdateStyle('darkreader--invert', root);
    setInversionStyleValue(invertStyle);
    shadowRootsWithOverrides.add(root);
}

/**
 * The page discarded this shadow root (#88, ADR 0012): stop writing to its sheet and stop
 * holding it. Its slots stay in `staticStyleMap`, a WeakMap, so a root the page puts back
 * reuses them through `createShadowStaticStyleOverrides`.
 */
function releaseShadowStaticStyleOverrides(root: ShadowRoot) {
    const inlineStyle = staticStyleMap.get(root)?.get('darkreader--inline');
    if (inlineStyle) {
        detachInlineStyleSheet(inlineStyle);
    }
    shadowRootsWithOverrides.delete(root);
}

function replaceCSSTemplates($cssText: string) {
    // Two load-time rewrites of the synced catalog, both replacing things the engine used to
    // provide by writing to page-owned elements: the scheme attribute on <html> (ADR 0001
    // item 7) and the inline marker attributes (ADR 0006 D4). Doing it here keeps the catalog
    // itself unedited, so E9's scheduled sync stays clean.
    //
    // Turned on by this change, and only by it. `ENGINE_WRITES_INLINE_MARKERS` guarded it
    // until now: while the engine still wrote the markers they worked exactly as upstream
    // intended, and rewriting the catalog could only break them.
    const resolved = rewriteCatalogMarkers(
        resolveSchemeSelectors($cssText, theme!.mode ? 'dark' : 'dimmed'),
    );
    return resolved.replace(/\${(.+?)}/g, (_, $color) => {
        const color = parseColorWithCache($color);
        if (color) {
            const lightness = getSRGBLightness(color.r, color.g, color.b);
            if (lightness > 0.5) {
                return modifyBackgroundColor(color, theme!);
            }
            return modifyForegroundColor(color, theme!);
        }
        logWarn("Couldn't parse CSSTemplate's color.");
        return $color;
    });
}

function cleanFallbackStyle() {
    const fallback = staticStyleMap.get(document)?.get('darkreader--fallback');
    if (fallback) {
        fallback.textContent = '';
    }
}

function createDynamicStyleOverrides() {
    cancelRendering();

    const allStyles = getManageableStyles(document);

    const newManagers = allStyles
        .filter((style) => !styleManagers.has(style))
        .map((style) => createManager(style));
    newManagers
        .map((manager) => manager.details({secondRound: false}))
        .filter((detail) => detail && detail.rules.length > 0)
        .forEach((detail) => {
            variablesStore.addRulesForMatching(detail!.rules);
        });

    variablesStore.matchVariablesAndDependents();
    variablesStore.setOnRootVariableChange(() => {
        const rootVarsStyle = createOrUpdateStyle('darkreader--root-vars');
        variablesStore.putRootVars(rootVarsStyle, theme!);
    });
    const rootVarsStyle = createOrUpdateStyle('darkreader--root-vars');
    variablesStore.putRootVars(rootVarsStyle, theme!);

    styleManagers.forEach((manager) => manager.render(theme!, ignoredImageAnalysisSelectors!));
    if (loadingStyles.size === 0) {
        cleanFallbackStyle();
    }
    newManagers.forEach((manager) => manager.watch());

    const inlineStyleElements = toArray(document.querySelectorAll(INLINE_STYLE_SELECTOR)) as HTMLElement[];
    iterateShadowHosts(document.documentElement, (host) => {
        createShadowStaticStyleOverrides(host.shadowRoot!);
        const elements = host.shadowRoot!.querySelectorAll(INLINE_STYLE_SELECTOR);
        if (elements.length > 0) {
            push(inlineStyleElements, elements);
        }
    });
    inlineStyleElements.forEach((el: HTMLElement) => overrideInlineStyle(el, theme!, ignoredInlineSelectors, ignoredImageAnalysisSelectors));
    // Flush synchronously: the per-element registration above coalesces its sheet writes to
    // the next frame, and waiting for it would leave inline-styled content unthemed for a
    // frame on every render.
    commitInlineStyles();
    // #87: debug builds only. What the inline engine could not theme, so the gap is visible.
    logInfo('Inline styles', inlineStyleStats());
    handleAdoptedStyleSheets(document);
    variablesStore.matchVariablesAndDependents();

    tryInvertChromePDF();
}

let loadingStylesCounter = 0;
const loadingStyles = new Set<number>();

function createManager(element: StyleElement) {
    const loadingStyleId = ++loadingStylesCounter;
    logInfo(`New manager for element, with loadingStyleID ${loadingStyleId}`, element);
    function loadingStart() {
        if (!isDOMReady() || !documentIsVisible()) {
            loadingStyles.add(loadingStyleId);
            logInfo(`Current amount of styles loading: ${loadingStyles.size}`);

            const fallbackStyle = createOrUpdateStyle('darkreader--fallback');
            if (!fallbackStyle.textContent) {
                fallbackStyle.textContent = getModifiedFallbackStyle(theme!, {strict: false});
            }
        }
    }

    function loadingEnd() {
        loadingStyles.delete(loadingStyleId);
        logInfo(`Removed loadingStyle ${loadingStyleId}, now awaiting: ${loadingStyles.size}`);
        logInfo(`To-do to be loaded`, loadingStyles);
        if (loadingStyles.size === 0 && isDOMReady()) {
            cleanFallbackStyle();
        }
    }

    function update() {
        const details = manager.details({secondRound: true});
        if (!details) {
            return;
        }
        variablesStore.addRulesForMatching(details.rules);
        variablesStore.matchVariablesAndDependents();
        manager.render(theme!, ignoredImageAnalysisSelectors);
        if (__TEST__) {
            document.dispatchEvent(new CustomEvent('__darkreader__test__dynamicUpdateComplete'));
        }
    }

    const manager = manageStyle(element, {update, loadingStart, loadingEnd});
    styleManagers.set(element, manager);

    return manager;
}

function removeManager(element: StyleElement) {
    const manager = styleManagers.get(element);
    if (manager) {
        manager.destroy();
        styleManagers.delete(element);
    }
}

const throttledRenderAllStyles = throttle((callback?: () => void) => {
    styleManagers.forEach((manager) => manager.render(theme!, ignoredImageAnalysisSelectors));
    adoptedStyleManagers.forEach((manager) => manager.render(theme!, ignoredImageAnalysisSelectors));
    callback && callback();
});

const cancelRendering = function () {
    throttledRenderAllStyles.cancel();
};

function onDOMReady() {
    if (loadingStyles.size === 0) {
        cleanFallbackStyle();
        return;
    }
    logWarn(`DOM is ready, but still have styles being loaded.`, loadingStyles);
}

function runDynamicStyle() {
    createDynamicStyleOverrides();
    watchForUpdates();
}

function createThemeAndWatchForUpdates() {
    createStaticStyleOverrides();

    if (!documentIsVisible() && !theme!.immediateModify) {
        setDocumentVisibilityListener(runDynamicStyle);
    } else {
        runDynamicStyle();
    }

    changeMetaThemeColorWhenAvailable(theme!);
}

function unwrap<T>(value: T): T {
    return (value as any)?.wrappedJSObject ?? value;
}

function handleAdoptedStyleSheets(node: ShadowRoot | Document) {
    if (canHaveAdoptedStyleSheets(node)) {
        forEach(isFirefox ? unwrap(node.adoptedStyleSheets) : node.adoptedStyleSheets, (s) => {
            // Our own sheet is output, not page content: its rules are not page variables.
            if (!isOwnedSheet(s)) {
                variablesStore.addRulesForMatching(s.cssRules);
            }
        });
        const newManger = createAdoptedStyleSheetOverride(node);
        adoptedStyleManagers.push(newManger);
        newManger.render(theme!, ignoredImageAnalysisSelectors);
        newManger.watch((sheets) => {
            sheets.forEach((s) => {
                variablesStore.addRulesForMatching(s.cssRules);
            });
            variablesStore.matchVariablesAndDependents();
            newManger.render(theme!, ignoredImageAnalysisSelectors);
        });
    }
}

function watchForUpdates() {
    const managedStyles = Array.from(styleManagers.keys());
    watchForStyleChanges(managedStyles, ({created, updated, removed, moved}) => {
        const stylesToRemove = removed;
        const stylesToManage = created.concat(updated).concat(moved)
            .filter((style) => !styleManagers.has(style));
        const stylesToRestore = moved
            .filter((style) => styleManagers.has(style));
        logInfo(`Styles to be removed:`, stylesToRemove);
        stylesToRemove.forEach((style) => removeManager(style));
        const newManagers = stylesToManage
            .map((style) => createManager(style));
        newManagers
            .map((manager) => manager.details({secondRound: false}))
            .filter((detail) => detail && detail.rules.length > 0)
            .forEach((detail) => {
                variablesStore.addRulesForMatching(detail!.rules);
            });
        variablesStore.matchVariablesAndDependents();
        newManagers.forEach((manager) => manager.render(theme!, ignoredImageAnalysisSelectors));
        newManagers.forEach((manager) => manager.watch());
        stylesToRestore.forEach((style) => styleManagers.get(style)!.restore());
    }, (shadowRoot) => {
        createShadowStaticStyleOverrides(shadowRoot);
        handleAdoptedStyleSheets(shadowRoot);
    });

    watchForInlineStyles((element) => {
        overrideInlineStyle(element, theme!, ignoredInlineSelectors, ignoredImageAnalysisSelectors);
        if (element === document.documentElement) {
            const styleAttr = element.getAttribute('style') || '';
            if (styleAttr.includes('--')) {
                variablesStore.matchVariablesAndDependents();
                const rootVarsStyle = createOrUpdateStyle('darkreader--root-vars');
                variablesStore.putRootVars(rootVarsStyle, theme!);
            }
        }
    }, (root) => {
        createShadowStaticStyleOverrides(root);
        const inlineStyleElements = root.querySelectorAll(INLINE_STYLE_SELECTOR) as NodeListOf<HTMLElement>;
        if (inlineStyleElements.length > 0) {
            forEach(inlineStyleElements, (el: HTMLElement) => overrideInlineStyle(el, theme!, ignoredInlineSelectors, ignoredImageAnalysisSelectors));
            commitInlineStyles();
        }
    }, releaseShadowStaticStyleOverrides);

    addDOMReadyListener(onDOMReady);
    setupDocumentPiPFontFix();
}

function stopWatchingForUpdates() {
    styleManagers.forEach((manager) => manager.pause());
    stopWatchingForStyleChanges();
    stopWatchingForInlineStyles();
    removeDOMReadyListener(onDOMReady);
    cleanReadyStateCompleteListeners();
}

let metaObserver: MutationObserver | null = null;
let headObserver: MutationObserver | null = null;

function addMetaListener() {
    // Idempotent. Upstream relied on the page <meta> marker to make the caller below
    // early-return on a second call, so this was only ever reached once. Item 10 removed that
    // marker, which quietly made a second call reachable — and reassigning without
    // disconnecting would leak an observer and double every callback.
    metaObserver?.disconnect();
    metaObserver = new MutationObserver(() => {
        if (document.querySelector('meta[name="darkreader-lock"]')) {
            metaObserver?.disconnect();
            removeDynamicTheme();
        }
    });
    metaObserver.observe(document.head, {childList: true, subtree: true});
}

// ADR 0001 item 10. Upstream used page DOM as an IPC channel between extension instances:
// it appended <meta name="darkreader" content=INSTANCE_ID> to announce itself, and a
// transient <meta name="darkreader-lock"> to tell an older instance to stand down. Both are
// insertions into page-owned <head>, and a page MutationObserver fires on each — including
// on the lock's insert AND its removal a microtask later, which is exactly the transient
// violation a before/after snapshot cannot see (ADR 0002 C4).
//
// Two instances of THIS extension share one isolated world, so they can coordinate through
// module state with no page involvement at all. That is what the marker is replaced with.
//
// Reading the page for a foreign marker is kept and is not a violation: reads are pure, and
// it is how we still detect a real Dark Reader install and stand down rather than
// double-theming. We just no longer write our own.
declare global {
    interface Window {
        __duskwrightInstance?: string;
    }
}

function createDarkReaderInstanceMarker() {
    window.__duskwrightInstance = INSTANCE_ID;
}

function isDRLocked() {
    return document.querySelector('meta[name="darkreader-lock"]') != null;
}

function isAnotherDarkReaderInstanceActive() {
    // Another instance of US, coordinated through the shared isolated world.
    if (window.__duskwrightInstance) {
        if (window.__duskwrightInstance !== INSTANCE_ID) {
            return true;
        }
        // Already registered as this instance. Upstream got this early-return from finding
        // its own <meta> marker; that marker is gone, so the state check has to provide it.
        return false;
    }
    // A foreign instance (e.g. a real Dark Reader install) still announces itself in page
    // DOM. Reading that is pure, and standing down is the polite behaviour.
    const meta: HTMLMetaElement | null = document.querySelector('meta[name="darkreader"]');
    if (meta) {
        if (meta.content !== INSTANCE_ID) {
            return true;
        }
        return false;
    }
    createDarkReaderInstanceMarker();
    return false;
}

// Give them a second chance,
// but never a third
let interceptorAttempts = 2;

function interceptOldScript({success, failure}: {success: () => void; failure: () => void}) {
    if (--interceptorAttempts <= 0) {
        failure();
        return;
    }

    const oldMeta = document.head.querySelector('meta[name="darkreader"]') as HTMLMetaElement | null;
    if (!oldMeta || oldMeta.content === INSTANCE_ID) {
        return;
    }

    // The lock <meta> is gone. It existed to signal an older instance of the same extension
    // to stop, and same-extension instances now share isolated-world state, so the signal
    // needs no page involvement. A foreign instance was never obliged to honour it anyway.
    window.__duskwrightInstance = INSTANCE_ID;
    queueMicrotask(success);
}

function selectRelevantFix(documentURL: string, fixes: DynamicThemeFix[] | null): DynamicThemeFix | null {
    if (!fixes) {
        return null;
    }
    if (fixes.length === 0 || fixes[0].url[0] !== '*') {
        logWarn('selectRelevantFix() failed to construct a single fix', documentURL, fixes);
        return null;
    }

    const relevantFixIndex = findRelevantFix(documentURL, fixes);
    return relevantFixIndex ? combineFixes([fixes[0], fixes[relevantFixIndex]]) : fixes[0];
}

function tryInvertChromePDF() {
    if (!document.body || !chrome.dom) {
        return;
    }

    const root = chrome.dom.openOrClosedShadowRoot(document.body);
    if (!root || !root.querySelector('link[href$="/pdf_embedder.css"]')) {
        return;
    }

    const sheet = new CSSStyleSheet();
    sheet.replaceSync('[type="application/pdf"] { filter: invert(1) contrast(0.9); }');
    root.adoptedStyleSheets.push(sheet);
    cleaners.push(() => {
        const index = root.adoptedStyleSheets.indexOf(sheet);
        if (index >= 0) {
            root.adoptedStyleSheets.splice(index, 1);
        }
    });
}

// A theme request can be deferred until <head> exists or vetoed by a page lock.
let onActiveChange: ((active: boolean) => void) | null = null;

/**
 * TODO: expose this function to API builds via src/api function enable()
 */
export function createOrUpdateDynamicTheme(theme: Theme, dynamicThemeFixes: DynamicThemeFix[] | null, iframe: boolean, onChange: ((active: boolean) => void) | null = null): void {
    onActiveChange = onChange;
    const dynamicThemeFix = selectRelevantFix(document.location.href, dynamicThemeFixes);

    // Most websites will have only the generic fix applied ('*'), some will have generic fix and one site-specific fix (two in total),
    // and very few will have multiple site-specific fixes
    // TODO: add a navigation listener here for this case

    createOrUpdateDynamicThemeInternal(theme, dynamicThemeFix, iframe);
}

let prevTheme: Theme | null = null;
let prevFixes: DynamicThemeFix | null = null;

/**
 * Note: This function should be directly used only in API builds, it is exported by this fle
 * only for use in src/api/enable() for backwards compatibility,
 * extension should use only createOrUpdateDynamicTheme()
 */
export function createOrUpdateDynamicThemeInternal(themeConfig: Theme, dynamicThemeFixes: DynamicThemeFix | null, iframe: boolean): void {
    theme = themeConfig;
    fixes = dynamicThemeFixes;

    const colorAffectingKeys: Array<keyof Theme> = [
        'brightness',
        'contrast',
        'darkSchemeBackgroundColor',
        'darkSchemeTextColor',
        'grayscale',
        'lightSchemeBackgroundColor',
        'lightSchemeTextColor',
        'sepia',
    ];

    if (prevTheme && prevFixes && !isDRLocked()) {
        const themeKeys = new Set<keyof Theme>([
            ...(Object.keys(theme) as Array<keyof Theme>),
            ...(Object.keys(prevTheme) as Array<keyof Theme>),
        ]);

        let onlyColorsChanged = true;
        for (const key of themeKeys) {
            if (theme[key] !== prevTheme[key] && !colorAffectingKeys.includes(key)) {
                onlyColorsChanged = false;
                break;
            }
        }

        if (onlyColorsChanged && JSON.stringify(fixes) !== JSON.stringify(prevFixes)) {
            onlyColorsChanged = false;
        }

        if (onlyColorsChanged) {
            const palette = getColorPalette();
            clearColorPalette();
            palette.background.forEach((color) => modifyBackgroundColor(color, theme!));
            palette.text.forEach((color) => modifyForegroundColor(color, theme!));
            palette.border.forEach((color) => modifyBorderColor(color, theme!));
            onActiveChange?.(true);
            return;
        }

        clearColorPalette();
        // #86: inline rules are cached per element without the theme; re-theme them all.
        resetInlineStyleRules();
    }

    if (fixes) {
        ignoredImageAnalysisSelectors = Array.isArray(fixes.ignoreImageAnalysis) ? fixes.ignoreImageAnalysis : [];
        ignoredInlineSelectors = Array.isArray(fixes.ignoreInlineStyle) ? fixes.ignoreInlineStyle : [];
        setIgnoredCSSURLs(Array.isArray(fixes.ignoreCSSUrl) ? fixes.ignoreCSSUrl : []);
    } else {
        ignoredImageAnalysisSelectors = [];
        ignoredInlineSelectors = [];
        setIgnoredCSSURLs([]);
    }

    if (theme.immediateModify) {
        setIsDOMReady(() => {
            return true;
        });
    }

    isIFrame = iframe;

    const ready = () => {
        const success = () => {
            // ADR 0001 item 7: data-darkreader-mode / -scheme used to be written onto <html>
            // here. <html> is page-owned. The scheme is now resolved statically into our own
            // catalog CSS (resolveSchemeSelectors), and nothing read the mode attribute.
            prevTheme = theme;
            prevFixes = fixes;
            addMetaListener();
            createThemeAndWatchForUpdates();
            onActiveChange?.(true);
        };

        const failure = () => {
            removeDynamicTheme();
        };

        if (isDRLocked()) {
            if (prevTheme) {
                failure();
                return;
            }
            // No active theme to restore. Only the startup fallback may be present.
            removeFallback();
            cleanFallbackStyle();
            onActiveChange?.(false);
            onActiveChange = null;
        } else if (isAnotherDarkReaderInstanceActive()) {
            interceptOldScript({
                success,
                failure,
            });
        } else {
            success();
        }
    };

    if (document.head) {
        ready();
    } else {
        if (!isFirefox) {
            const fallbackStyle = createOrUpdateStyle('darkreader--fallback');
            fallbackStyle.textContent = getModifiedFallbackStyle(theme, {strict: true});
        }

        headObserver?.disconnect();
        headObserver = new MutationObserver(() => {
            if (document.head) {
                headObserver?.disconnect();
                ready();
            }
        });
        cleaners.push(() => {
            headObserver?.disconnect();
            headObserver = null;
        });
        headObserver.observe(document, {childList: true, subtree: true});
    }
}

function removeProxy() {
    document.dispatchEvent(new CustomEvent('__darkreader__cleanUp'));
}

const cleaners: Array<() => void> = [];

let pipListenerRegistered = false;

function setupDocumentPiPFontFix(): void {
    if (pipListenerRegistered) {
        return;
    }
    const docPiP = (window as any).documentPictureInPicture;
    if (!docPiP) {
        return;
    }
    pipListenerRegistered = true;

    function collectFontSheetCSS(): string {
        const fontSheetRules: string[] = [];
        for (const sheet of document.styleSheets) {
            try {
                const rules = Array.from(sheet.cssRules);
                if (rules.some((rule) => rule instanceof CSSFontFaceRule)) {
                    rules.forEach((rule) => fontSheetRules.push(rule.cssText));
                }
            } catch (e) {
                // Cross-origin sheets may throw
            }
        }
        return fontSheetRules.join('\n');
    }

    function getPipDoc(): Document | null {
        return (docPiP.window?.document as Document) ?? null;
    }

    // The font rules go on a constructed sheet adopted by the PiP document, appended once. A sheet
    // constructed in this window cannot be adopted by another document (NotAllowedError, measured),
    // so it is constructed with the PiP window's own constructor.
    // Each PiP window is a new document, so the sheet is remembered together with its document.
    let pipFontSheet: CSSStyleSheet | null = null;
    let pipFontSheetDoc: Document | null = null;

    function injectFontCSS(fontCSS: string): void {
        const pipDoc = getPipDoc();
        const PipSheet = (pipDoc?.defaultView as (Window & {CSSStyleSheet: typeof CSSStyleSheet}) | null | undefined)?.CSSStyleSheet;
        if (!pipDoc || !PipSheet) {
            return;
        }
        if (!pipFontSheet || pipFontSheetDoc !== pipDoc) {
            pipFontSheetDoc = pipDoc;
            pipFontSheet = new PipSheet();
            pipFontSheet.replaceSync(fontCSS);
        }
        pipFontSheet.disabled = false;
        if (!pipDoc.adoptedStyleSheets.includes(pipFontSheet)) {
            pipDoc.adoptedStyleSheets.push(pipFontSheet);
        }
    }

    function removeFontCSS(): void {
        // The sheet stays in the array (append-only); disabling it stops it applying.
        if (pipFontSheet) {
            pipFontSheet.disabled = true;
        }
    }

    function onPiPEnter(): void {
        const pipDoc = getPipDoc();
        if (!pipDoc || pipDoc.querySelector('meta[name="darkreader-lock"]')) {
            return;
        }
        const fontCSS = collectFontSheetCSS();
        if (!fontCSS) {
            return;
        }
        injectFontCSS(fontCSS);
        const observer = new MutationObserver(() => {
            if (pipDoc.querySelector('meta[name="darkreader-lock"]')) {
                observer.disconnect();
                docPiP.removeEventListener('enter', onPiPEnter);
                removeFontCSS();
                return;
            }
            injectFontCSS(fontCSS);
        });
        observer.observe(pipDoc, {childList: true, subtree: true});
        cleaners.push(() => observer.disconnect());
        (docPiP.window as Window).addEventListener('unload', () => observer.disconnect());
    }

    docPiP.addEventListener('enter', onPiPEnter);
    cleaners.push(() => {
        docPiP.removeEventListener('enter', onPiPEnter);
        removeFontCSS();
        pipListenerRegistered = false;
    });
}

export function removeDynamicTheme(): void {
    onActiveChange?.(false);
    // Nothing to un-write here any more: the theme no longer marks <html>.
    cleanDynamicThemeCache();
    removeFallback();
    staticStyleMap = new WeakMap();
    if (document.head) {
        restoreMetaThemeColor();
        removeProxy();
    }
    shadowRootsWithOverrides.clear();
    forEach(styleManagers.keys(), (el) => removeManager(el));
    loadingStyles.clear();
    cleanLoadingLinks();
    // No node of ours carries `.darkreader` any more (ADR 0008), so removing nodes by that class
    // could only ever remove page-owned ones — e.g. a real Dark Reader install's.

    adoptedStyleManagers.forEach((manager) => manager.destroy());
    adoptedStyleManagers.splice(0);
    // After every manager has released its slot: empty and disable the owned sheets (ADR 0008).
    releaseOwnedSheets();

    metaObserver && metaObserver.disconnect();
    scheduleInversionStyleUpdate.cancel();

    cleaners.forEach((clean) => clean());
    cleaners.splice(0);
}

export function cleanDynamicThemeCache(): void {
    onActiveChange = null;
    variablesStore.clear();
    parsedURLCache.clear();
    cleanFilterSelectors();
    removeDocumentVisibilityListener();
    cancelRendering();
    stopWatchingForUpdates();
    cleanModificationCache();
    clearColorCache();
    releaseVariablesSheet();
    prevTheme = null;
    prevFixes = null;
}
