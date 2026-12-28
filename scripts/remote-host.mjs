import http from 'node:http';
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const DEFAULT_PORT = 8787;
const POLL_TIMEOUT_MS = 25_000;
const BRIDGE_STALE_MS = 35_000;
const TASK_TIMEOUT_MS = 10 * 60_000;
const REMOTE_CLIENT_PATH = '/tauri/remote-host/client.js';
const FORWARDED_RESOURCE_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since'];
const SKIPPED_RESOURCE_HEADERS = new Set([
    'content-length',
    'content-encoding',
    'transfer-encoding',
    'connection',
    'keep-alive',
]);
// Must match is_host_resource_path in src-tauri/crates/tt-contracts/src/client_asset_paths.rs.
const HOST_RESOURCE_PREFIXES = [
    '/characters/',
    '/User Avatars/',
    '/User%20Avatars/',
    '/backgrounds/',
    '/assets/',
    '/user/images/',
    '/user/files/',
    '/scripts/extensions/third-party/',
];
const BRIDGE_CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '86400',
};
const BRIDGE_RESPONSE_CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Private-Network': 'true',
};
const CONTENT_TYPES = {
    '.css': 'text/css; charset=utf-8',
    '.gif': 'image/gif',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.ogg': 'audio/ogg',
    '.otf': 'font/otf',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ttf': 'font/ttf',
    '.txt': 'text/plain; charset=utf-8',
    '.wav': 'audio/wav',
    '.wasm': 'application/wasm',
    '.webm': 'video/webm',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
};

const DESKTOP_HOST = { platform: desktopPlatform(), kind: 'desktop' };

function desktopPlatform() {
    if (process.platform === 'win32') return 'windows';
    if (process.platform === 'darwin') return 'macos';
    if (process.platform === 'linux') return 'linux';
    throw new Error(`Unsupported desktop platform: ${process.platform}`);
}

/** @param {string | undefined} userAgent */
function hostIdentityForUserAgent(userAgent = '') {
    if (/Android/i.test(userAgent)) {
        return { platform: 'android', kind: 'mobile' };
    }
    if (/iPhone|iPad|iPod/i.test(userAgent)) {
        return { platform: 'ios', kind: 'mobile' };
    }
    return DESKTOP_HOST;
}

/** @param {string} pathname */
function isHostResourcePath(pathname) {
    return pathname === '/css/user.css'
        || pathname === '/thumbnail'
        || HOST_RESOURCE_PREFIXES.some(prefix => pathname.startsWith(prefix));
}

/** @param {string} html @param {{ platform: string, kind: string }} identity */
function injectRemoteClient(html, identity) {
    const head = [
        '<script>',
        `window.__TAURITAVERN_HOST__ = Object.freeze(${JSON.stringify(identity)});`,
        'window.__TAURITAVERN_REMOTE__ = true;',
        '</script>',
        `<script type="module" src="${REMOTE_CLIENT_PATH}"></script>`,
    ].join('\n');
    return html.replace('</head>', `${head}\n</head>`);
}

/** @param {string} urlPath */
function decodePath(urlPath) {
    let decoded = decodeURIComponent(urlPath);
    if (decoded.endsWith('/')) {
        decoded += 'index.html';
    }
    return decoded;
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {
    res.writeHead(status, { ...BRIDGE_RESPONSE_CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {string} text */
function sendText(res, status, text) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(text);
}

/** @param {import('node:http').IncomingMessage} req */
async function readJson(req) {
    const chunks = [];
    for await (const chunk of req) {
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * @param {{ root?: string }} [options]
 */
export function createRemoteHost({ root = ROOT } = {}) {
    const queue = [];
    const waiters = [];
    const pending = new Map();
    let nextTaskId = 1;
    let lastBridgePollAt = 0;

    function bridgeOnline() {
        return Date.now() - lastBridgePollAt <= BRIDGE_STALE_MS;
    }

    function takeWaiter() {
        while (waiters.length > 0) {
            const waiter = waiters.shift();
            clearTimeout(waiter.timer);
            if (!waiter.res.writableEnded) {
                return waiter;
            }
        }
        return null;
    }

    function pump() {
        while (queue.length > 0) {
            const waiter = takeWaiter();
            if (!waiter) {
                return;
            }
            const task = queue.shift();
            waiter.res.writeHead(200, {
                ...BRIDGE_RESPONSE_CORS_HEADERS,
                'Content-Type': 'application/json; charset=utf-8',
            });
            waiter.res.end(JSON.stringify(task));
        }
    }

    /** @param {Record<string, unknown>} task */
    function enqueueTask(task) {
        const id = nextTaskId++;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                if (!pending.delete(id)) {
                    return;
                }
                const index = queue.findIndex(item => item.id === id);
                if (index >= 0) {
                    queue.splice(index, 1);
                }
                resolve({
                    ok: false,
                    status: 504,
                    error: { message: 'Remote bridge task timed out' },
                });
            }, TASK_TIMEOUT_MS);
            timer.unref?.();
            pending.set(id, { resolve, timer });
            queue.push({ ...task, id });
            pump();
        });
    }

    /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
    function handlePoll(req, res) {
        lastBridgePollAt = Date.now();
        const waiter = { res, timer: null };
        waiter.timer = setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) {
                waiters.splice(index, 1);
            }
            if (!res.writableEnded) {
                res.writeHead(204, BRIDGE_RESPONSE_CORS_HEADERS);
                res.end();
            }
        }, POLL_TIMEOUT_MS);
        waiter.timer.unref?.();
        waiters.push(waiter);
        res.on('close', () => {
            clearTimeout(waiter.timer);
            const index = waiters.indexOf(waiter);
            if (index >= 0) {
                waiters.splice(index, 1);
            }
            if (!res.writableEnded) {
                lastBridgePollAt = 0;
            }
        });
        pump();
    }

    /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
    async function handleInvoke(req, res) {
        const body = await readJson(req);
        if (!bridgeOnline()) {
            sendJson(res, 200, { ok: false, error: { message: 'Remote bridge is not connected' } });
            return;
        }
        const result = await enqueueTask({ kind: 'invoke', ...body });
        sendJson(res, 200, result);
    }

    /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
    async function handleResult(req, res) {
        const result = await readJson(req);
        const waiting = pending.get(result.id);
        if (waiting) {
            const { id, ...payload } = result;
            pending.delete(id);
            clearTimeout(waiting.timer);
            waiting.resolve(payload);
        }
        res.writeHead(204, BRIDGE_RESPONSE_CORS_HEADERS);
        res.end();
    }

    /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
    async function handleHostResource(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendText(res, 405, 'Method Not Allowed');
            return;
        }
        if (!bridgeOnline()) {
            sendText(res, 503, 'Remote bridge is not connected');
            return;
        }
        /** @type {Record<string, string>} */
        const headers = {};
        for (const name of FORWARDED_RESOURCE_HEADERS) {
            const value = req.headers[name];
            if (value !== undefined) {
                headers[name] = Array.isArray(value) ? value.join(', ') : value;
            }
        }
        const result = await enqueueTask({
            kind: 'resource',
            url: req.url,
            method: req.method,
            headers,
        });
        if (!result.ok) {
            const message = result.error?.message ?? 'Remote host resource request failed';
            sendText(res, result.status ?? 502, message);
            return;
        }
        /** @type {Record<string, string>} */
        const responseHeaders = {};
        for (const [name, value] of Object.entries(result.headers ?? {})) {
            if (!SKIPPED_RESOURCE_HEADERS.has(name.toLowerCase())) {
                responseHeaders[name] = String(value);
            }
        }
        const body = result.body ? Buffer.from(result.body, 'base64') : Buffer.alloc(0);
        res.writeHead(result.status, responseHeaders);
        res.end(req.method === 'HEAD' ? undefined : body);
    }

    /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @param {string} pathname */
    async function handleStatic(req, res, pathname, identity) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendText(res, 405, 'Method Not Allowed');
            return;
        }
        const filePath = path.resolve(root, '.' + decodePath(pathname));
        if (filePath !== root && !filePath.startsWith(root + path.sep)) {
            sendText(res, 403, 'Forbidden');
            return;
        }
        let content;
        try {
            const info = await stat(filePath);
            if (!info.isFile()) {
                sendText(res, 404, 'Not Found');
                return;
            }
            content = await readFile(filePath);
        } catch (error) {
            if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
                sendText(res, 404, 'Not Found');
                return;
            }
            throw error;
        }
        if (filePath === path.join(root, 'index.html')) {
            content = Buffer.from(injectRemoteClient(content.toString('utf8'), identity));
        }
        res.writeHead(200, {
            'Content-Type': CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
            'Cache-Control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : content);
    }

    const server = http.createServer((req, res) => {
        void route(req, res).catch((error) => {
            console.error('TauriTavern remote host request failed:', error);
            if (!res.headersSent) {
                sendText(res, 500, error instanceof Error ? error.message : String(error));
            } else {
                res.destroy();
            }
        });
    });

    /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
    async function route(req, res) {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (req.method === 'OPTIONS' && url.pathname.startsWith('/__remote/')) {
            res.writeHead(204, BRIDGE_CORS_HEADERS);
            res.end();
            return;
        }
        if (url.pathname === '/__remote/poll') {
            handlePoll(req, res);
            return;
        }
        if (url.pathname === '/__remote/result') {
            await handleResult(req, res);
            return;
        }
        if (url.pathname === '/__remote/invoke') {
            await handleInvoke(req, res);
            return;
        }
        if (isHostResourcePath(url.pathname)) {
            await handleHostResource(req, res);
            return;
        }
        await handleStatic(req, res, url.pathname, hostIdentityForUserAgent(req.headers['user-agent']));
    }

    return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const server = createRemoteHost();
    server.listen(DEFAULT_PORT, '0.0.0.0', () => {
        console.log(`TauriTavern remote host listening on http://0.0.0.0:${server.address().port}`);
    });
}