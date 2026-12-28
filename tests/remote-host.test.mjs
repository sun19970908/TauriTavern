import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRemoteHost } from '../scripts/remote-host.mjs';

async function startHost(t) {
    const server = createRemoteHost();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const address = server.address();
    return `http://127.0.0.1:${address.port}`;
}

function postJson(url, body) {
    return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

test('invoke round-trips through the PC bridge and preserves structured errors', async (t) => {
    const base = await startHost(t);
    const pollPromise = fetch(`${base}/__remote/poll`);
    const invokePromise = postJson(`${base}/__remote/invoke`, {
        command: 'read_generation_stream',
        args: { streamId: 'stream-1', afterSeq: 0 },
        headers: { 'x-test': 'yes' },
    });

    const pollResponse = await pollPromise;
    assert.equal(pollResponse.headers.get('access-control-allow-origin'), '*');
    const task = await pollResponse.json();
    assert.equal(task.kind, 'invoke');
    assert.equal(task.command, 'read_generation_stream');
    assert.deepEqual(task.args, { streamId: 'stream-1', afterSeq: 0 });
    assert.deepEqual(task.headers, { 'x-test': 'yes' });

    const resultPost = await postJson(`${base}/__remote/result`, {
        id: task.id,
        ok: false,
        error: { value: { BadRequest: 'integrity' } },
    });
    assert.equal(resultPost.status, 204);

    const response = await invokePromise;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        ok: false,
        error: { value: { BadRequest: 'integrity' } },
    });
});

test('host resource paths are fetched through the bridge', async (t) => {
    const base = await startHost(t);
    const pollPromise = fetch(`${base}/__remote/poll`);
    const resourcePromise = fetch(`${base}/thumbnail?type=bg&file=a.png`, {
        headers: { Range: 'bytes=0-3' },
    });

    const task = await (await pollPromise).json();
    assert.equal(task.kind, 'resource');
    assert.equal(task.url, '/thumbnail?type=bg&file=a.png');
    assert.equal(task.headers.range, 'bytes=0-3');

    const resultPost = await postJson(`${base}/__remote/result`, {
        id: task.id,
        ok: true,
        status: 206,
        headers: {
            'content-type': 'image/png',
            'content-length': '999',
            'content-range': 'bytes 0-3/10',
        },
        body: Buffer.from('abcd').toString('base64'),
    });
    assert.equal(resultPost.status, 204);

    const response = await resourcePromise;
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('content-range'), 'bytes 0-3/10');
    assert.notEqual(response.headers.get('content-length'), '999');
    assert.equal(await response.text(), 'abcd');
});

test('PC bridge endpoints allow cross-origin requests from the PC page', async (t) => {
    const base = await startHost(t);
    const response = await fetch(`${base}/__remote/result`, { method: 'OPTIONS' });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(response.headers.get('access-control-allow-private-network'), 'true');
});

test('invoke fails fast when the PC bridge is not connected', async (t) => {
    const base = await startHost(t);
    const response = await postJson(`${base}/__remote/invoke`, { command: 'get_world_names' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        ok: false,
        error: { message: 'Remote bridge is not connected' },
    });
});