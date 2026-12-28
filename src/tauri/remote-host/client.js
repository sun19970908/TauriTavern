// @ts-check

import { decodeBase64ToBytes, encodeBytesToBase64 } from '../main/binary-utils.js';

const nativeClipboardWrite = navigator.clipboard?.writeText?.bind(navigator.clipboard);
const browserOpen = window.open.bind(window);

/** @param {unknown} value */
function toHeaders(value) {
    if (!value) {
        return undefined;
    }
    /** @type {Record<string, string>} */
    const headers = {};
    new Headers(/** @type {HeadersInit} */ (value)).forEach((headerValue, name) => {
        headers[name] = headerValue;
    });
    return headers;
}

/** @param {unknown} args */
function encodeArguments(args) {
    if (args instanceof ArrayBuffer || ArrayBuffer.isView(args)) {
        return { body: encodeBytesToBase64(args) };
    }
    return args === undefined ? {} : { args };
}

/** @param {unknown} text */
async function writeClipboard(text) {
    if (nativeClipboardWrite) {
        return nativeClipboardWrite(String(text));
    }

    const textarea = document.createElement('textarea');
    textarea.value = String(text);
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    textarea.remove();
    if (!copied) {
        throw new Error('Remote host clipboard write failed');
    }
}

const localCommands = {
    get_window_snapshot: () => null,
    get_notification_permission_state: () => 'denied',
    request_notification_permission: () => 'denied',
    show_system_notification: () => undefined,
    'plugin:clipboard-manager|write_text': ({ text }) => writeClipboard(text),
    'plugin:opener|open_url': ({ url }) => {
        browserOpen(url, '_blank', 'noopener');
    },
};

/**
 * @param {string} command
 * @param {unknown} [args]
 * @param {{ headers?: HeadersInit }} [options]
 */
async function invoke(command, args, options) {
    if (Object.hasOwn(localCommands, command)) {
        return localCommands[/** @type {keyof typeof localCommands} */ (command)](/** @type {any} */ (args ?? {}));
    }

    const response = await fetch('/__remote/invoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, ...encodeArguments(args), headers: toHeaders(options?.headers) }),
    });
    const result = await response.json();
    if (!result.ok) {
        const error = result.error;
        throw Object.hasOwn(error, 'value') ? error.value : new Error(error.message);
    }
    return result.binary !== undefined
        ? decodeBase64ToBytes(result.binary).buffer
        : result.value;
}

let eventsWarned = false;

const currentWindow = {
    isFullscreen: async () => Boolean(document.fullscreenElement),
    /** @param {boolean} fullscreen */
    setFullscreen: async (fullscreen) => {
        if (fullscreen) {
            await document.documentElement.requestFullscreen();
        } else {
            await document.exitFullscreen();
        }
    },
    innerSize: () => ({ width: window.innerWidth, height: window.innerHeight }),
    outerPosition: () => ({ x: window.screenX, y: window.screenY }),
    onResized: () => () => {},
    onMoved: () => () => {},
    destroy: async () => {},
};

window.__TAURI__ = {
    core: { invoke },
    event: {
        async listen() {
            if (!eventsWarned) {
                eventsWarned = true;
                console.warn('TauriTavern remote host: native Tauri events are not forwarded.');
            }
            return () => {};
        },
    },
    window: {
        getCurrentWindow: () => currentWindow,
    },
};