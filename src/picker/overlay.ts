// The picker overlay. One host node on <html>, closed shadow root, removed on exit.
// Nothing here writes to a page element: the only node added to the page is our own host.

import {generateSelector} from './selector';
import type {GeneratedSelector} from './selector';

export const HOST_ID = 'duskwright-host';

export interface PickerCallbacks {
    /** The user clicked, or pressed Enter on, an element whose selector matches exactly that element. */
    onCommit(generated: GeneratedSelector): void;
    /** The overlay was removed, by commit, Esc or `stop()`. */
    onExit(): void;
}

export interface PickerSession {
    stop(): void;
}

export function formatLabel(el: Element, generated: GeneratedSelector): string[] {
    const classes = Array.from(el.classList).map((c) => `.${c}`).join('');
    const lines = [
        `${el.tagName.toLowerCase()}${classes}`,
        generated.selector,
        `confidence ${Math.round(generated.confidence * 100)}%`,
    ];
    if (generated.expectedMatches !== 1) {
        lines.push(`cannot save: selector matches ${generated.expectedMatches} elements`);
    }
    return lines;
}

/**
 * The element a traversal key moves to, or null for "no move": above <html>, a leaf, the edge of
 * the siblings, or a key that is not a traversal key. Light DOM only (parentElement, children and
 * element siblings never cross a shadow boundary), and `host` is skipped wherever it would be the
 * result, so traversal never lands on our own overlay.
 */
export function traverse(from: Element, key: string, host: Element): Element | null {
    let next: Element | null;
    switch (key) {
        case 'ArrowUp':
            next = from.parentElement;
            return next === host ? null : next;
        case 'ArrowDown':
            next = from.firstElementChild;
            while (next === host && next) {
                next = next.nextElementSibling;
            }
            return next;
        case 'ArrowLeft':
            next = from.previousElementSibling;
            while (next === host && next) {
                next = next.previousElementSibling;
            }
            return next;
        case 'ArrowRight':
            next = from.nextElementSibling;
            while (next === host && next) {
                next = next.nextElementSibling;
            }
            return next;
        default:
            return null;
    }
}

const TRAVERSAL_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

function isHandledKey(e: KeyboardEvent): boolean {
    if (e.ctrlKey || e.metaKey || e.altKey) {
        return false;
    }
    return e.key === 'Enter' || TRAVERSAL_KEYS.includes(e.key);
}

const SWALLOWED: Array<keyof DocumentEventMap> = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'contextmenu'];

const NOTICE_MS = 4000;

/**
 * Shows a short message in our own shadow root, on the same exempt host the picker uses, and
 * removes it again. For outcomes the user must see after the picker has already closed.
 */
export function showPickerNotice(message: string): void {
    document.getElementById(HOST_ID)?.remove();
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({mode: 'closed'});
    const note = document.createElement('div');
    note.setAttribute('role', 'alert');
    note.style.cssText = 'position:fixed;right:16px;bottom:16px;max-width:360px;padding:8px 12px;font:13px/1.4 system-ui,sans-serif;color:#fff;background:#8c1d2b;border-radius:4px;pointer-events:none;';
    note.textContent = message;
    shadow.append(note);
    document.documentElement.appendChild(host);
    setTimeout(() => host.remove(), NOTICE_MS);
}

export function startPicker(callbacks: PickerCallbacks): PickerSession {
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({mode: 'closed'});
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;display:none;box-sizing:border-box;border:2px solid #7aa2f7;background:rgba(122,162,247,.18);pointer-events:none;';
    const label = document.createElement('div');
    label.style.cssText = 'position:fixed;display:none;max-width:480px;padding:4px 8px;font:12px/1.4 monospace;color:#fff;background:#1a1b26;border-radius:4px;white-space:pre-wrap;word-break:break-all;pointer-events:none;';
    shadow.append(box, label);

    let hovered: Element | null = null;
    let generated: GeneratedSelector | null = null;

    function target(x: number, y: number): Element | null {
        const el = document.elementFromPoint(x, y);
        return el && el !== host ? el : null;
    }

    function render(): void {
        if (!hovered || !hovered.isConnected) {
            box.style.display = 'none';
            label.style.display = 'none';
            generated = null;
            return;
        }
        const rect = hovered.getBoundingClientRect();
        generated = generateSelector(hovered);
        Object.assign(box.style, {
            display: 'block',
            left: `${rect.left}px`,
            top: `${rect.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
        });
        label.textContent = formatLabel(hovered, generated).join('\n');
        const below = rect.bottom + 4;
        const top = below + 80 > innerHeight ? Math.max(0, rect.top - 84) : below;
        Object.assign(label.style, {display: 'block', left: `${Math.max(0, rect.left)}px`, top: `${top}px`});
    }

    // The picker acts on the user's own input only; events a page script dispatches are ignored.
    function onMove(e: PointerEvent): void {
        if (!e.isTrusted) {
            return;
        }
        hovered = target(e.clientX, e.clientY);
        render();
    }

    function swallow(e: Event): void {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
    }

    /** Commits what `render()` last showed, if it is saveable. Returns whether the picker stopped. */
    function commit(): boolean {
        if (hovered && generated && generated.expectedMatches === 1) {
            const picked = generated;
            stop();
            callbacks.onCommit(picked);
            return true;
        }
        return false;
    }

    // Stopping on a keydown removes our listeners before the key is released, so the release
    // would reach the page. Swallow it: the listener runs once, on the next keyup of any key.
    function swallowReleaseOf(key: string): void {
        window.addEventListener('keyup', (up) => {
            if (up.key === key) {
                swallow(up);
            }
        }, {capture: true, once: true});
    }

    function onClick(e: MouseEvent): void {
        if (!e.isTrusted) {
            return;
        }
        swallow(e);
        const clicked = target(e.clientX, e.clientY);
        // A selection widened or narrowed with the keyboard stays while the click lands inside it.
        if (!(hovered && clicked && hovered.contains(clicked))) {
            hovered = clicked;
        }
        render();
        commit();
    }

    function onKey(e: KeyboardEvent): void {
        if (!e.isTrusted) {
            return;
        }
        if (e.key === 'Escape') {
            swallow(e);
            stop();
            swallowReleaseOf('Escape');
            return;
        }
        if (!isHandledKey(e)) {
            return;
        }
        swallow(e);
        if (e.key === 'Enter') {
            // Re-render first so the commit uses the page as it is now, as a click does.
            render();
            if (commit()) {
                swallowReleaseOf('Enter');
            }
        } else if (hovered) {
            const next = traverse(hovered, e.key, host);
            if (next) {
                hovered = next;
                render();
            }
        }
    }

    function onKeyRelease(e: KeyboardEvent): void {
        if (!e.isTrusted) {
            return;
        }
        if (isHandledKey(e)) {
            swallow(e);
        }
    }

    function stop(): void {
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('click', onClick, true);
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('keyup', onKeyRelease, true);
        window.removeEventListener('keypress', onKeyRelease, true);
        document.removeEventListener('scroll', render, true);
        SWALLOWED.forEach((type) => document.removeEventListener(type, swallow, true));
        host.remove();
        callbacks.onExit();
    }

    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('click', onClick, true);
    // Capture listeners on window run before document and element listeners. A page capture
    // listener on window that was registered before ours still runs first; we cannot beat that.
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKeyRelease, true);
    window.addEventListener('keypress', onKeyRelease, true);
    document.addEventListener('scroll', render, true);
    SWALLOWED.forEach((type) => document.addEventListener(type, swallow, true));
    document.documentElement.appendChild(host);

    return {stop};
}
