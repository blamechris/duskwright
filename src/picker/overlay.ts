// The picker overlay. One host node on <html>, closed shadow root, removed on exit.
// Nothing here writes to a page element: the only node added to the page is our own host.

import {generateSelector} from './selector';
import type {GeneratedSelector} from './selector';

export const HOST_ID = 'duskwright-host';

export interface PickerCallbacks {
    /** The user clicked an element whose selector matches exactly that element. */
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

const SWALLOWED: Array<keyof DocumentEventMap> = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'contextmenu'];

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

    function onMove(e: PointerEvent): void {
        hovered = target(e.clientX, e.clientY);
        render();
    }

    function swallow(e: Event): void {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
    }

    function onClick(e: MouseEvent): void {
        swallow(e);
        hovered = target(e.clientX, e.clientY);
        render();
        if (hovered && generated && generated.expectedMatches === 1) {
            const picked = generated;
            stop();
            callbacks.onCommit(picked);
        }
    }

    function onKey(e: KeyboardEvent): void {
        if (e.key === 'Escape') {
            swallow(e);
            stop();
        }
    }

    function stop(): void {
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('scroll', render, true);
        SWALLOWED.forEach((type) => document.removeEventListener(type, swallow, true));
        host.remove();
        callbacks.onExit();
    }

    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('scroll', render, true);
    SWALLOWED.forEach((type) => document.addEventListener(type, swallow, true));
    document.documentElement.appendChild(host);

    return {stop};
}
