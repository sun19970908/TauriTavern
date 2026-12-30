import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createSaveActivityTracker,
    isSaveInvokeCommand,
    SAVE_ACTIVITY_EVENT,
} from '../src/scripts/tauri/save-activity.js';
import {
    createSaveStatusIndicator,
    SAVE_STATUS_MIN_VISIBLE_MS,
    SAVE_STATUS_SETTLE_MS,
    SAVE_STATUS_TEXT,
} from '../src/scripts/tauri/save-status-indicator.js';

function fakePill() {
    const state = { text: null, shows: 0, hides: 0 };
    return {
        state,
        show(text) { state.text = text; state.shows += 1; },
        hide() { state.text = null; state.hides += 1; },
    };
}

function fakeClock() {
    const clock = { t: 0, timers: [], nextId: 1 };
    clock.now = () => clock.t;
    clock.schedule = (fn, ms) => {
        const id = clock.nextId++;
        clock.timers.push({ id, fn, at: clock.t + ms });
        return id;
    };
    clock.cancel = id => { clock.timers = clock.timers.filter(timer => timer.id !== id); };
    clock.advance = ms => {
        const target = clock.t + ms;
        for (;;) {
            clock.timers.sort((a, b) => a.at - b.at);
            const next = clock.timers[0];
            if (!next || next.at > target) break;
            clock.timers.shift();
            clock.t = next.at;
            next.fn();
        }
        clock.t = target;
    };
    return clock;
}

function fakeTarget() {
    const listeners = new Map();
    return {
        addEventListener: (name, fn) => listeners.set(name, fn),
        removeEventListener: name => listeners.delete(name),
        emit: detail => listeners.get(SAVE_ACTIVITY_EVENT)?.({ detail }),
        size: () => listeners.size,
    };
}

function setup() {
    const pill = fakePill();
    const clock = fakeClock();
    const target = fakeTarget();
    const indicator = createSaveStatusIndicator({
        pill, target, now: clock.now, schedule: clock.schedule, cancel: clock.cancel,
    });
    return { pill, clock, target, indicator };
}

test('save command classification covers persistence without matching reads or generation', () => {
    for (const command of [
        'begin_settings_commit',
        'append_settings_commit_chunk',
        'finish_chat_commit',
        'abort_world_info_commit',
        'begin_extension_store_commit',
        'save_preset',
        'update_tauritavern_settings',
        'write_extension_store_entry',
        'stage_file_chunk',
        'upload_avatar',
        'set_character_chat_store_json',
        'resolve_agent_chat_commit',
    ]) {
        assert.equal(isSaveInvokeCommand(command), true, command);
    }

    for (const command of [
        'get_sillytavern_settings',
        'get_world_names',
        'count_text_tokens',
        'generate_chat_completion',
        'start_chat_completion_stream',
        'resolve_agent_prompt_assembly',
        'set_drawer_bar_items',
        'download_ollama_model',
        'open_cold_chat',
    ]) {
        assert.equal(isSaveInvokeCommand(command), false, command);
    }
});

test('activity tracker emits pending counts around save invocations only', async () => {
    const target = new EventTarget();
    const pending = [];
    target.addEventListener(SAVE_ACTIVITY_EVENT, event => pending.push(event.detail.pending));
    const tracker = createSaveActivityTracker(target);

    const result = await tracker.track('save_preset', Promise.resolve('saved'));
    assert.equal(result, 'saved');
    assert.deepEqual(pending, [1, 0]);

    const read = tracker.track('get_world_names', Promise.resolve(['world']));
    assert.deepEqual(await read, ['world']);
    assert.deepEqual(pending, [1, 0]);

    await assert.rejects(tracker.track('write_secret', Promise.reject(new Error('disk full'))), /disk full/);
    assert.equal(tracker.pending, 0);
    assert.deepEqual(pending, [1, 0, 1, 0]);
});

test('the indicator shows the generic saving text and settles after activity', () => {
    const { pill, clock, target } = setup();

    target.emit({ pending: 1 });
    assert.equal(pill.state.text, SAVE_STATUS_TEXT);
    assert.equal(pill.state.text, '数据保存中');

    target.emit({ pending: 2 });
    assert.equal(pill.state.text, SAVE_STATUS_TEXT);

    target.emit({ pending: 0 });
    clock.advance(SAVE_STATUS_SETTLE_MS);
    assert.equal(pill.state.text, '数据保存中');

    clock.advance(SAVE_STATUS_MIN_VISIBLE_MS - SAVE_STATUS_SETTLE_MS);
    assert.equal(pill.state.text, null);
});

test('a new save during the settle delay keeps the indicator visible', () => {
    const { pill, clock, target } = setup();

    target.emit({ pending: 1 });
    target.emit({ pending: 0 });
    clock.advance(100);
    target.emit({ pending: 1 });
    clock.advance(SAVE_STATUS_SETTLE_MS + SAVE_STATUS_MIN_VISIBLE_MS);
    assert.equal(pill.state.text, SAVE_STATUS_TEXT);

    target.emit({ pending: 0 });
    clock.advance(SAVE_STATUS_SETTLE_MS);
    assert.equal(pill.state.text, null);
});
