import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createSaveActivityTracker,
    isSaveInvokeCommand,
    SAVE_ACTIVITY_EVENT,
} from '../src/scripts/tauri/save-activity.js';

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
