type OverrideFactory<T, P extends keyof T> = (native: T[P] & ((...args: any[]) => any)) => (this: T, ...args: Parameters<typeof native>) => ReturnType<typeof native>;

export function injectProxy(enableStyleSheetsProxy: boolean, enableCustomElementRegistryProxy: boolean): void {
    document.dispatchEvent(new CustomEvent('__darkreader__inlineScriptsAllowed'));

    const cleaners: Array<() => void> = [];

    function cleanUp() {
        cleaners.forEach((clean) => clean());
        cleaners.splice(0);
    }

    function documentEventListener(type: string, listener: (e: CustomEvent) => void, options?: AddEventListenerOptions) {
        document.addEventListener(type, listener as EventListener, options);
        cleaners.push(() => document.removeEventListener(type, listener as EventListener));
    }

    documentEventListener('__darkreader__cleanUp', cleanUp);

    function overrideProperty<T, P extends keyof T>(cls: {prototype: T}, prop: P, overrides: Record<string, OverrideFactory<T, P>>) {
        const proto = cls.prototype;
        const oldDescriptor = Object.getOwnPropertyDescriptor(proto, prop);
        if (!oldDescriptor) {
            return;
        }
        const newDescriptor: PropertyDescriptor = {...oldDescriptor};
        (Object.keys(overrides) as Array<keyof PropertyDescriptor>).forEach((key) => {
            const factory = overrides[key];
            newDescriptor[key] = factory(oldDescriptor[key]);
        });
        Object.defineProperty(proto, prop, newDescriptor);
        cleaners.push(() => Object.defineProperty(proto, prop, oldDescriptor));
    }

    function override<T, P extends keyof T>(cls: {prototype: T}, prop: P, factory: OverrideFactory<T, P>) {
        overrideProperty(cls, prop, {value: factory});
    }

    function isDRElement(element?: Element) {
        return element?.classList?.contains('darkreader');
    }

    function isDRSheet(sheet: CSSStyleSheet) {
        return isDRElement(sheet.ownerNode as Element);
    }

    const updateSheetEvent = new CustomEvent('__darkreader__updateSheet');
    const adoptedSheetChangeEvent = new CustomEvent('__darkreader__adoptedStyleSheetChange');
    const shadowDomAttachingEvent = new CustomEvent('__darkreader__shadowDomAttaching', {bubbles: true});
    const adoptedSheetOwners = new WeakMap<CSSStyleSheet, Set<Document | ShadowRoot>>();
    const adoptedDeclarationSheets = new WeakMap<CSSStyleDeclaration, CSSStyleSheet>();

    function onAdoptedSheetChange(sheet: CSSStyleSheet) {
        const owners = adoptedSheetOwners.get(sheet);
        owners?.forEach((node) => {
            if (node.isConnected) {
                node.dispatchEvent(adoptedSheetChangeEvent);
            } else {
                owners.delete(node);
            }
        });
    }

    function reportSheetChange(sheet: CSSStyleSheet) {
        if (sheet.ownerNode && !isDRSheet(sheet)) {
            sheet.ownerNode.dispatchEvent(updateSheetEvent);
        }
        if (adoptedSheetOwners.has(sheet)) {
            onAdoptedSheetChange(sheet);
        }
    }

    // Returns the promise the page must receive. It is one derived promise carrying no other
    // reaction, so a rejection the page leaves unhandled still raises exactly one
    // `unhandledrejection` whose `promise` is the object the page holds.
    function reportSheetChangeAsync(sheet: CSSStyleSheet, promise: Promise<any>): Promise<any> {
        if (!(promise && promise instanceof Promise)) {
            return promise;
        }
        const {ownerNode} = sheet;
        const notifyOwner = Boolean(ownerNode) && !isDRSheet(sheet);
        const notifyAdopted = adoptedSheetOwners.has(sheet);
        return promise.then((result) => {
            if (notifyOwner) {
                ownerNode!.dispatchEvent(updateSheetEvent);
            }
            if (notifyAdopted) {
                onAdoptedSheetChange(sheet);
            }
            return result;
        });
    }

    override(CSSStyleSheet, 'addRule', (native) => function (...args: any[]) {
        native.apply(this, args);
        reportSheetChange(this);
        // Should always returns -1 https://developer.mozilla.org/en-US/docs/Web/API/CSSStyleSheet/addRule#Return_value.
        return -1;
    });

    override(CSSStyleSheet, 'insertRule', (native) => function (...args: any[]) {
        const returnValue = native.apply(this, args) as number;
        reportSheetChange(this);
        return returnValue;
    });

    override(CSSStyleSheet, 'deleteRule', (native) => function (...args: any[]) {
        native.apply(this, args);
        reportSheetChange(this);
    });

    override(CSSStyleSheet, 'removeRule', (native) => function (...args: any[]) {
        native.apply(this, args);
        reportSheetChange(this);
    });

    override(CSSStyleSheet, 'replace', (native) => function (...args: any[]) {
        return reportSheetChangeAsync(this, native.apply(this, args));
    });

    override(CSSStyleSheet, 'replaceSync', (native) => function (...args: any[]) {
        native.apply(this, args);
        reportSheetChange(this);
    });

    override(Element, 'attachShadow', (native) => function (...args: any[]) {
        this.dispatchEvent(shadowDomAttachingEvent);
        return native.apply(this, args);
    });

    // Reference:
    // https://github.com/darkreader/darkreader/issues/6480#issuecomment-897696175
    const shouldWrapHTMLElement = location.hostname === 'baidu.com' || location.hostname.endsWith('.baidu.com');
    if (shouldWrapHTMLElement) {
        override(Element, 'getElementsByTagName', (native) => function (tagName: string): NodeListOf<HTMLElement> {
            if (tagName !== 'style') {
                return native.call(this, tagName);
            }

            const getCurrentElementValue = () => {
                const elements: NodeListOf<HTMLElement> = native.call(this, tagName);

                return Object.setPrototypeOf([...elements].filter((element: HTMLElement) =>
                    element && !isDRElement(element)
                ), NodeList.prototype);
            };

            let elements = getCurrentElementValue();
            const nodeListBehavior: ProxyHandler<NodeListOf<HTMLElement>> = {
                get: function (_: NodeListOf<HTMLElement>, property: string) {
                    return getCurrentElementValue()[Number(property) || property];
                },
            };
            elements = new Proxy(elements, nodeListBehavior);
            return elements;
        });
    }

    // Reference:
    // https://github.com/darkreader/darkreader/issues/10300#issuecomment-1317445632
    const shouldProxyChildNodes = [
        'brilliant.org',
        'www.vy.no',
    ].includes(location.hostname);
    if (shouldProxyChildNodes) {
        overrideProperty(Node, 'childNodes', {
            get: (native) => function (): NodeListOf<ChildNode> {
                const childNodes: NodeListOf<ChildNode> = native.call(this);
                return Object.setPrototypeOf([...childNodes].filter((element: ChildNode) => {
                    return !isDRElement(element as Element);
                }), NodeList.prototype);
            },
        });
    }

    function resolveCustomElement(tag: string) {
        customElements.whenDefined(tag).then(() => {
            document.dispatchEvent(new CustomEvent('__darkreader__isDefined', {detail: {tag}}));
        }, () => {
            // An invalid name makes whenDefined() reject; without a handler that surfaces as an
            // unhandledrejection the page would not otherwise see (the page's own define() throws).
        });
    }

    documentEventListener('__darkreader__addUndefinedResolver', (e: CustomEvent<{tag: string}>) => resolveCustomElement(e.detail.tag));

    if (enableCustomElementRegistryProxy) {
        override(CustomElementRegistry, 'define', (native) => function (...args: any[]) {
            resolveCustomElement(args[0]);
            native.apply(this, args);
        });
    }

    let blobURLAllowed: boolean | null = null;

    function checkBlobURLSupport() {
        if (blobURLAllowed != null) {
            document.dispatchEvent(new CustomEvent('__darkreader__blobURLCheckResponse', {detail: {blobURLAllowed}}));
            return;
        }

        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="transparent"/></svg>';
        const bytes = new Uint8Array(svg.length);
        for (let i = 0; i < svg.length; i++) {
            bytes[i] = svg.charCodeAt(i);
        }
        const blob = new Blob([bytes], {type: 'image/svg+xml'});
        const objectURL = URL.createObjectURL(blob);
        const image = new Image();
        image.onload = () => {
            blobURLAllowed = true;
            sendBlobURLCheckResponse();
        };
        image.onerror = () => {
            blobURLAllowed = false;
            sendBlobURLCheckResponse();
        };
        image.src = objectURL;
    }

    function sendBlobURLCheckResponse() {
        document.dispatchEvent(new CustomEvent('__darkreader__blobURLCheckResponse', {detail: {blobURLAllowed}}));
    }

    documentEventListener('__darkreader__blobURLCheckRequest', checkBlobURLSupport);

    if (enableStyleSheetsProxy) {
        overrideProperty(Document, 'styleSheets', {
            get: (native) => function () {
                const getCurrentValue = () => {
                    const docSheets: StyleSheetList = native.call(this);
                    const filteredSheets = [...docSheets].filter((styleSheet) => styleSheet.ownerNode && !isDRSheet(styleSheet));
                    (filteredSheets as unknown as StyleSheetList).item = (item: number) => filteredSheets[item];
                    return Object.setPrototypeOf(filteredSheets, StyleSheetList.prototype);
                };

                let elements = getCurrentValue();
                const styleSheetListBehavior: ProxyHandler<StyleSheetList> = {
                    get: function (_: StyleSheetList, property: string) {
                        return getCurrentValue()[property];
                    },
                };
                elements = new Proxy(elements, styleSheetListBehavior);
                return elements;
            },
        });
    }

    const adoptedSheetsSourceProxies = new WeakMap<CSSStyleSheet[], CSSStyleSheet[]>();
    const adoptedSheetsProxySources = new WeakMap<CSSStyleSheet[], CSSStyleSheet[]>();
    const adoptedSheetsChangeEvent = new CustomEvent('__darkreader__adoptedStyleSheetsChange');
    const adoptedSheetOverrideCache = new WeakSet<CSSStyleSheet>();
    const adoptedSheetsSnapshots = new WeakMap<Document | ShadowRoot, CSSStyleSheet[]>();

    const isDRAdoptedSheetOverride = (sheet: CSSStyleSheet) => {
        if (!sheet || !sheet.cssRules) {
            return false;
        }
        if (adoptedSheetOverrideCache.has(sheet)) {
            return true;
        }
        if (sheet.cssRules.length > 0 && sheet.cssRules[0].cssText.startsWith('#__darkreader__adoptedOverride')) {
            adoptedSheetOverrideCache.add(sheet);
            return true;
        }
        return false;
    };

    const areArraysEqual = (a: any[], b: any[]) => {
        return a.length === b.length && a.every((x, i) => x === b[i]);
    };

    const onAdoptedSheetsChange = (node: Document | ShadowRoot) => {
        const prev = adoptedSheetsSnapshots.get(node);
        const curr = (node.adoptedStyleSheets || []).filter((s) => !isDRAdoptedSheetOverride(s));
        adoptedSheetsSnapshots.set(node, curr);
        if (!prev || !areArraysEqual(prev, curr)) {
            curr.forEach((sheet) => {
                if (!adoptedSheetOwners.has(sheet)) {
                    adoptedSheetOwners.set(sheet, new Set());
                }
                adoptedSheetOwners.get(sheet)!.add(node);
                for (const rule of sheet.cssRules) {
                    const declaration = (rule as CSSStyleRule).style;
                    if (declaration) {
                        adoptedDeclarationSheets.set(declaration, sheet);
                    }
                }
            });
            node.dispatchEvent(adoptedSheetsChangeEvent);
        }
    };

    const proxyAdoptedSheetsArray = (node: Document | ShadowRoot, source: CSSStyleSheet[]) => {
        if (adoptedSheetsProxySources.has(source)) {
            return source;
        }
        if (adoptedSheetsSourceProxies.has(source)) {
            return adoptedSheetsSourceProxies.get(source)!;
        }
        const proxy = new Proxy(source, {
            deleteProperty(target, property) {
                delete target[property as any];
                return true;
            },
            set(target, property, value) {
                target[property as any] = value;
                if (property === 'length') {
                    onAdoptedSheetsChange(node);
                }
                return true;
            },
        });
        adoptedSheetsSourceProxies.set(source, proxy);
        adoptedSheetsProxySources.set(proxy, source);
        return proxy;
    };

    [Document, ShadowRoot].forEach((ctor: {prototype: Document | ShadowRoot}) => {
        overrideProperty(ctor, 'adoptedStyleSheets', {
            get: (native) => function () {
                const source = native.call(this) as CSSStyleSheet[];
                return proxyAdoptedSheetsArray(this, source);
            },
            set: (native) => function (source) {
                if (adoptedSheetsProxySources.has(source)) {
                    source = adoptedSheetsProxySources.get(source);
                }
                native.call(this, source);
                onAdoptedSheetsChange(this);
            },
        });
    });

    const adoptedDeclarationChangeEvent = new CustomEvent('__darkreader__adoptedStyleDeclarationChange');
    (['setProperty', 'removeProperty'] as Array<keyof CSSStyleDeclaration>).forEach((key) => {
        override(CSSStyleDeclaration, key, (native) => {
            return function (...args: any[]) {
                const returnValue = native.apply(this, args);
                const sheet = adoptedDeclarationSheets.get(this);
                if (sheet) {
                    const owners = adoptedSheetOwners.get(sheet);
                    if (owners) {
                        owners.forEach((node) => {
                            node.dispatchEvent(adoptedDeclarationChangeEvent);
                        });
                    }
                }
                return returnValue;
            };
        });
    });
}
