/**
 * @jest-environment jsdom
 */
import {HOST_ID, startPicker, traverse} from '../../../src/picker/overlay';
import type {PickerSession} from '../../../src/picker/overlay';
import type {GeneratedSelector} from '../../../src/picker/selector';

const host = () => document.createElement('div');

/**
 * jsdom marks every scripted event untrusted when it is dispatched, and `isTrusted` cannot be
 * redefined. So `trusted()` registers the event, and a window capture listener (the first to run
 * for any event) flips the implementation flag after dispatch has reset it. Events not passed
 * through `trusted()` stay untrusted.
 */
const registered = new WeakSet<Event>();
window.addEventListener('pointermove', markTrusted, true);
window.addEventListener('click', markTrusted, true);
window.addEventListener('keydown', markTrusted, true);
window.addEventListener('keyup', markTrusted, true);
window.addEventListener('keypress', markTrusted, true);

function markTrusted(e: Event): void {
    if (registered.has(e)) {
        const impl = Object.getOwnPropertySymbols(e).find((s) => s.description === 'impl');
        (e as any)[impl!].isTrusted = true;
    }
}

function trusted<T extends Event>(e: T): T {
    registered.add(e);
    return e;
}

describe('traverse', () => {
    let h: Element;
    beforeEach(() => {
        document.body.innerHTML = '<header id="a"><b id="leaf"></b></header><p id="b"></p><main id="c"></main>';
        h = host();
        h.id = HOST_ID;
    });

    it('ArrowUp goes to the parent and stops above <html>', () => {
        expect(traverse(document.getElementById('a')!, 'ArrowUp', h)).toBe(document.body);
        expect(traverse(document.body, 'ArrowUp', h)).toBe(document.documentElement);
        expect(traverse(document.documentElement, 'ArrowUp', h)).toBeNull();
    });

    it('ArrowDown goes to the first element child and stops at a leaf', () => {
        expect(traverse(document.getElementById('a')!, 'ArrowDown', h)).toBe(document.getElementById('leaf'));
        expect(traverse(document.getElementById('leaf')!, 'ArrowDown', h)).toBeNull();
    });

    it('ArrowLeft and ArrowRight walk element siblings and stop at the edges', () => {
        const a = document.getElementById('a')!;
        const b = document.getElementById('b')!;
        const c = document.getElementById('c')!;
        expect(traverse(b, 'ArrowLeft', h)).toBe(a);
        expect(traverse(b, 'ArrowRight', h)).toBe(c);
        expect(traverse(a, 'ArrowLeft', h)).toBeNull();
        expect(traverse(c, 'ArrowRight', h)).toBeNull();
    });

    it('returns null for any other key', () => {
        expect(traverse(document.body, 'a', h)).toBeNull();
    });

    it('skips the host as a sibling and as a first child', () => {
        const c = document.getElementById('c')!;
        c.after(h);
        expect(traverse(c, 'ArrowRight', h)).toBeNull();
        c.before(h);
        expect(traverse(c, 'ArrowLeft', h)).toBe(document.getElementById('b'));
        expect(traverse(document.getElementById('b')!, 'ArrowRight', h)).toBe(c);

        document.body.prepend(h);
        expect(traverse(document.body, 'ArrowDown', h)).toBe(document.getElementById('a'));
        expect(traverse(document.getElementById('a')!, 'ArrowLeft', h)).toBeNull();
    });

    it('skips the host when it sits between two siblings', () => {
        const b = document.getElementById('b')!;
        b.after(h);
        expect(traverse(b, 'ArrowRight', h)).toBe(document.getElementById('c'));
        expect(traverse(document.getElementById('c')!, 'ArrowLeft', h)).toBe(b);
    });

    it('never returns the host from ArrowUp', () => {
        const inner = document.createElement('i');
        h.appendChild(inner);
        expect(traverse(inner, 'ArrowUp', h)).toBeNull();
    });
});

describe('startPicker keyboard traversal', () => {
    let session: PickerSession | null;
    let shadow: ShadowRoot;
    let shadowSpy: jest.SpyInstance;
    let hadElementFromPoint: boolean;
    let origElementFromPoint: typeof document.elementFromPoint;
    let pageListeners: Array<[EventTarget, string, (e: Event) => void]>;
    const listen = (on: EventTarget, type: string, fn: (e: Event) => void) => {
        on.addEventListener(type, fn);
        pageListeners.push([on, type, fn]);
    };
    let committed: GeneratedSelector[];
    let exits: number;

    const labelText = () => (shadow.lastElementChild as HTMLElement).textContent ?? '';
    const key = (type: string, k: string, init: KeyboardEventInit = {}) => {
        const e = trusted(new KeyboardEvent(type, {key: k, bubbles: true, cancelable: true, ...init}));
        document.body.dispatchEvent(e);
        return e;
    };

    beforeEach(() => {
        document.body.innerHTML = '<section id="one">1</section><section id="two">2</section><section id="three">3</section>';
        const orig = Element.prototype.attachShadow;
        shadowSpy = jest.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init: ShadowRootInit) {
            shadow = orig.call(this, init);
            return shadow;
        });
        hadElementFromPoint = Object.prototype.hasOwnProperty.call(document, 'elementFromPoint');
        origElementFromPoint = document.elementFromPoint;
        pageListeners = [];
        (document as any).elementFromPoint = () => document.getElementById('one');
        committed = [];
        exits = 0;
        session = startPicker({onCommit: (g) => committed.push(g), onExit: () => exits++});
        document.body.dispatchEvent(trusted(new MouseEvent('pointermove', {bubbles: true, clientX: 1, clientY: 1})));
    });

    afterEach(() => {
        session?.stop();
        session = null;
        shadowSpy.mockRestore();
        pageListeners.forEach(([on, type, fn]) => on.removeEventListener(type, fn));
        if (hadElementFromPoint) {
            (document as any).elementFromPoint = origElementFromPoint;
        } else {
            delete (document as any).elementFromPoint;
        }
    });

    it('moves the highlight and updates the label selector and confidence live', () => {
        expect(labelText()).toContain('#one');
        key('keydown', 'ArrowRight');
        expect(labelText()).toContain('#two');
        expect(labelText()).toMatch(/confidence \d+%/);
        key('keydown', 'ArrowRight');
        expect(labelText()).toContain('#three');
        key('keydown', 'ArrowLeft');
        expect(labelText()).toContain('#two');
        key('keydown', 'ArrowUp');
        expect(labelText()).toMatch(/^body/);
        key('keydown', 'ArrowDown');
        expect(labelText()).toContain('#one');
    });

    it('hides arrow keys from page listeners and prevents their default', () => {
        const seen: string[] = [];
        const record = (e: Event) => seen.push(`${e.type}:${(e as KeyboardEvent).key}`);
        listen(document, 'keydown', record);
        listen(document, 'keyup', record);
        listen(document.body, 'keydown', record);
        listen(document.body, 'keyup', record);
        const downs = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].map((k) => key('keydown', k));
        const ups = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].map((k) => key('keyup', k));
        expect(seen).toEqual([]);
        expect([...downs, ...ups].every((e) => e.defaultPrevented)).toBe(true);
    });

    it('swallows arrow keys even when nothing is hovered', () => {
        (document as any).elementFromPoint = () => null;
        document.body.dispatchEvent(trusted(new MouseEvent('pointermove', {bubbles: true})));
        const seen: Event[] = [];
        listen(document, 'keydown', (e) => seen.push(e));
        const e = key('keydown', 'ArrowDown');
        expect(e.defaultPrevented).toBe(true);
        expect(seen).toHaveLength(0);
    });

    it('does not swallow arrows with Ctrl, Meta or Alt', () => {
        const e = key('keydown', 'ArrowRight', {ctrlKey: true});
        expect(e.defaultPrevented).toBe(false);
        expect(labelText()).toContain('#one');
    });

    it('Enter commits the traversed element and removes the overlay', () => {
        key('keydown', 'ArrowRight');
        const e = key('keydown', 'Enter');
        expect(e.defaultPrevented).toBe(true);
        expect(committed).toHaveLength(1);
        expect(committed[0].selector).toBe('#two');
        expect(exits).toBe(1);
        expect(document.getElementById(HOST_ID)).toBeNull();
        session = null;
    });

    it('the release of the Enter or Escape that stopped the picker does not reach the page', () => {
        const seen: string[] = [];
        listen(document, 'keyup', (e) => seen.push((e as KeyboardEvent).key));
        key('keydown', 'Enter');
        expect(committed).toHaveLength(1);
        expect(key('keyup', 'Enter').defaultPrevented).toBe(true);
        session = startPicker({onCommit: (g) => committed.push(g), onExit: () => exits++});
        key('keydown', 'Escape');
        expect(key('keyup', 'Escape').defaultPrevented).toBe(true);
        session = null;
        expect(seen).toEqual([]);
        // The swallow is one-shot: the next release reaches the page.
        key('keyup', 'Escape');
        expect(seen).toEqual(['Escape']);
    });

    it('Enter on an element the page has removed commits nothing', () => {
        key('keydown', 'ArrowRight');
        document.getElementById('two')!.remove();
        key('keydown', 'Enter');
        expect(committed).toHaveLength(0);
        expect(document.getElementById(HOST_ID)).not.toBeNull();
    });

    it('a click without pointer movement commits the keyboard-widened selection', () => {
        key('keydown', 'ArrowUp');
        (document as any).elementFromPoint = () => document.getElementById('two');
        document.body.dispatchEvent(trusted(new MouseEvent('click', {bubbles: true, cancelable: true, clientX: 1, clientY: 1})));
        expect(committed).toHaveLength(1);
        expect(document.querySelector(committed[0].selector)).toBe(document.body);
        session = null;
    });

    it('a click outside the hovered element uses the click target', () => {
        (document as any).elementFromPoint = () => document.getElementById('three');
        document.body.dispatchEvent(trusted(new MouseEvent('click', {bubbles: true, cancelable: true, clientX: 1, clientY: 1})));
        expect(committed[0].selector).toBe('#three');
        session = null;
    });

    it('removes its key listeners on stop', () => {
        session!.stop();
        session = null;
        const seen: Event[] = [];
        listen(document, 'keydown', (e) => seen.push(e));
        const e = key('keydown', 'ArrowRight');
        expect(e.defaultPrevented).toBe(false);
        expect(seen).toHaveLength(1);
    });

    describe('events dispatched by page script', () => {
        const untrustedKey = (type: string, k: string) => {
            const e = new KeyboardEvent(type, {key: k, bubbles: true, cancelable: true});
            document.body.dispatchEvent(e);
            return e;
        };

        it('are untrusted, unlike the helper-marked events used elsewhere in this file', () => {
            const seen: boolean[] = [];
            listen(window, 'keydown', (e) => seen.push(e.isTrusted));
            untrustedKey('keydown', 'a');
            key('keydown', 'a');
            expect(seen).toEqual([false, true]);
        });

        it('a synthetic click does not commit and reaches the page', () => {
            const seen: Event[] = [];
            listen(document, 'click', (e) => seen.push(e));
            const click = new MouseEvent('click', {bubbles: true, cancelable: true, clientX: 1, clientY: 1});
            document.body.dispatchEvent(click);
            expect(committed).toHaveLength(0);
            expect(click.defaultPrevented).toBe(false);
            expect(seen).toHaveLength(1);
            expect(document.getElementById(HOST_ID)).not.toBeNull();
        });

        it('a synthetic Enter does not commit', () => {
            const e = untrustedKey('keydown', 'Enter');
            expect(committed).toHaveLength(0);
            expect(e.defaultPrevented).toBe(false);
            expect(document.getElementById(HOST_ID)).not.toBeNull();
        });

        it('a synthetic Escape does not stop the picker', () => {
            untrustedKey('keydown', 'Escape');
            expect(exits).toBe(0);
            expect(document.getElementById(HOST_ID)).not.toBeNull();
        });

        it('synthetic arrows and pointer moves do not move the selection', () => {
            expect(untrustedKey('keydown', 'ArrowRight').defaultPrevented).toBe(false);
            (document as any).elementFromPoint = () => document.getElementById('three');
            document.body.dispatchEvent(new MouseEvent('pointermove', {bubbles: true, clientX: 2, clientY: 2}));
            expect(labelText()).toContain('#one');
        });

        it('a synthetic key release is not swallowed', () => {
            expect(untrustedKey('keyup', 'ArrowRight').defaultPrevented).toBe(false);
        });
    });
});
