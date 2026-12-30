// @ts-check

import { SAVE_ACTIVITY_EVENT } from './save-activity.js';

/**
 * Renders the generic "数据保存中" hint in the bottom-left status pill.
 *
 * The pill markup lives here rather than in a shared module on purpose: this is
 * decoration only, and the chat progress indicator can later take over the same
 * pill with its richer `savechat 53%` / `savemeta` text.
 */

export const SAVE_STATUS_TEXT = '数据保存中';

/** A fast host write finishes in milliseconds; without a floor the line only flashes. */
export const SAVE_STATUS_MIN_VISIBLE_MS = 400;
export const SAVE_STATUS_SETTLE_MS = 300;

/** Same element id startup uses; an existing pill means startup still owns the line. */
const PILL_ID = 'tt-startup-status-overlay';

/**
 * Owns the shared pill, but only while it is free.
 * @returns {{ show: (text: string) => void, hide: () => void }}
 */
export function createSaveStatusPill() {
    /** @type {HTMLDivElement | null} */
    let owned = null;

    function ensure() {
        const existing = document.getElementById(PILL_ID);
        if (existing instanceof HTMLDivElement) return existing;

        const element = document.createElement('div');
        element.id = PILL_ID;
        element.style.position = 'fixed';
        element.style.left = '12px';
        element.style.bottom = '12px';
        element.style.zIndex = '999999';
        element.style.maxWidth = 'min(92vw, 560px)';
        element.style.padding = '6px 10px';
        element.style.borderRadius = '10px';
        element.style.background = 'rgba(0, 0, 0, 0.55)';
        element.style.color = '#fff';
        element.style.font = '12px/1.4 system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
        element.style.pointerEvents = 'none';
        element.style.whiteSpace = 'pre-wrap';
        element.textContent = '';
        document.body.appendChild(element);
        return element;
    }

    return {
        show(text) {
            if (owned) {
                owned.textContent = text;
                return;
            }
            if (document.getElementById(PILL_ID)) return; // Startup owns it.
            owned = ensure();
            owned.textContent = text;
        },
        hide() {
            if (!owned) return;
            owned.remove();
            owned = null;
        },
    };
}

/**
 * @typedef {{
 *   pill: { show: (text: string) => void, hide: () => void };
 *   target?: EventTarget;
 *   now?: () => number;
 *   schedule?: (callback: () => void, ms: number) => any;
 *   cancel?: (timer: any) => void;
 * }} SaveStatusIndicatorOptions
 */

/**
 * @param {SaveStatusIndicatorOptions} options
 */
export function createSaveStatusIndicator({
    pill,
    target = window,
    now = () => performance.now(),
    schedule = (callback, ms) => setTimeout(callback, ms),
    cancel = timer => clearTimeout(timer),
}) {
    let active = false;
    let shownAt = 0;
    /** @type {any} */
    let settleTimer = null;

    function cancelSettle() {
        if (settleTimer === null) return;
        cancel(settleTimer);
        settleTimer = null;
    }

    function present() {
        if (!active) {
            active = true;
            shownAt = now();
        }
        pill.show(SAVE_STATUS_TEXT);
    }

    function hide() {
        settleTimer = null;
        if (!active) return;
        const remaining = SAVE_STATUS_MIN_VISIBLE_MS - (now() - shownAt);
        if (remaining > 0) {
            settleTimer = schedule(hide, remaining);
            return;
        }
        active = false;
        pill.hide();
    }

    /** @param {Event} event */
    function onActivity(event) {
        const pending = Number(/** @type {CustomEvent} */ (event).detail?.pending ?? 0);
        if (pending > 0) {
            cancelSettle();
            present();
            return;
        }
        if (!active) return;
        cancelSettle();
        settleTimer = schedule(hide, SAVE_STATUS_SETTLE_MS);
    }

    target.addEventListener(SAVE_ACTIVITY_EVENT, onActivity);

    return {
        dispose() {
            target.removeEventListener(SAVE_ACTIVITY_EVENT, onActivity);
            cancelSettle();
            active = false;
            pill.hide();
        },
    };
}

export function installSaveStatusIndicator() {
    return createSaveStatusIndicator({ pill: createSaveStatusPill() });
}
