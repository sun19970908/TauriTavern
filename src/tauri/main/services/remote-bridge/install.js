// @ts-check

import { decodeBase64ToBytes, encodeBytesToBase64 } from '../../binary-utils.js';
import { invoke } from '../../../../tauri-bridge.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8787';
const POLL_DELAY_MS = 2000;

/** @typedef {{ id: number, kind: 'invoke', command: string, args?: unknown, body?: string, headers?: Record<string, string> }} InvokeTask */
/** @typedef {{ id: number, kind: 'resource', url: string, method: string, headers: Record<string, string> }} ResourceTask */
/** @typedef {InvokeTask | ResourceTask} BridgeTask */

/** @param {unknown} error */
function serializeError(error) {
    return error instanceof Error ? { message: error.message } : { value: error };
}

/** @param {unknown} value */
function serializeValue(value) {
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        return { binary: encodeBytesToBase64(value) };
    }
    return { value };
}

/** @param {InvokeTask} task @param {typeof invoke} invokeImpl */
async function executeInvoke(task, invokeImpl) {
    /** @type {unknown[]} */
    const callArgs = [];
    if (task.body !== undefined) {
        callArgs.push(decodeBase64ToBytes(task.body));
    } else if (Object.hasOwn(task, 'args')) {
        callArgs.push(task.args);
    }
    if (task.headers !== undefined) {
        if (callArgs.length === 0) {
            callArgs.push({});
        }
        callArgs.push({ headers: task.headers });
    }
    return await invokeImpl(task.command, ...callArgs);
}

/** @param {ResourceTask} task @param {typeof fetch} fetchImpl */
async function executeResource(task, fetchImpl) {
    const response = await fetchImpl(new URL(task.url, window.location.origin), {
        method: task.method,
        headers: task.headers,
        credentials: 'omit',
    });
    const body = task.method === 'HEAD' ? '' : encodeBytesToBase64(await response.arrayBuffer());
    return {
        ok: true,
        status: response.status,
        headers: Object.fromEntries(Array.from(response.headers)),
        body,
    };
}

/**
 * @param {{
 *   baseUrl?: string,
 *   fetchImpl?: typeof fetch,
 *   invokeImpl?: typeof invoke,
 * }} [options]
 */
export function installRemoteBridge({
    baseUrl = DEFAULT_BASE_URL,
    fetchImpl = window.fetch.bind(window),
    invokeImpl = invoke,
} = {}) {
    let warnedOffline = false;

    /** @param {number} id @param {Record<string, unknown>} payload */
    async function postResult(id, payload) {
        const response = await fetchImpl(`${baseUrl}/__remote/result`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, ...payload }),
        });
        if (!response.ok) {
            throw new Error(`Remote bridge result failed: ${response.status}`);
        }
    }

    /** @param {BridgeTask} task */
    async function handleTask(task) {
        let payload;
        if (task.kind === 'invoke') {
            try {
                payload = { ok: true, ...serializeValue(await executeInvoke(task, invokeImpl)) };
            } catch (error) {
                payload = { ok: false, error: serializeError(error) };
            }
        } else {
            try {
                payload = await executeResource(task, fetchImpl);
            } catch (error) {
                payload = { ok: false, status: 502, error: serializeError(error) };
            }
        }
        await postResult(task.id, payload);
    }

    async function poll() {
        for (;;) {
            try {
                const response = await fetchImpl(`${baseUrl}/__remote/poll`);
                if (response.status === 204) {
                    warnedOffline = false;
                    continue;
                }
                if (!response.ok) {
                    throw new Error(`Remote bridge poll failed: ${response.status}`);
                }
                warnedOffline = false;
                const task = /** @type {BridgeTask} */ (await response.json());
                void handleTask(task).catch(error => console.error('TauriTavern remote bridge task failed:', error));
            } catch (error) {
                if (!warnedOffline) {
                    warnedOffline = true;
                    console.warn('TauriTavern remote bridge: waiting for remote-host.', error);
                }
                await new Promise(resolve => setTimeout(resolve, POLL_DELAY_MS));
            }
        }
    }

    // Keep WebView2 timers alive while a phone request is waiting on a minimized window.
    if (globalThis.navigator?.locks) {
        void navigator.locks.request('tauritavern-remote-bridge', () => new Promise(() => {}));
    }

    void poll();
}