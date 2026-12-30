import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createSaveProgressIndicator,
    createSaveStatusPill,
    SAVE_PROGRESS_EVENT,
    SAVE_PROGRESS_MIN_VISIBLE_MS,
    SAVE_PROGRESS_SETTLE_MS,
    SAVE_PROGRESS_TEXT,
} from '../src/scripts/tauri/save-progress-indicator.js';
import { SAVE_ACTIVITY_EVENT } from '../src/scripts/tauri/save-activity.js';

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
        emit: detail => listeners.get(SAVE_PROGRESS_EVENT)?.({ detail }),
        emitActivity: detail => listeners.get(SAVE_ACTIVITY_EVENT)?.({ detail }),
        size: () => listeners.size,
    };
}

function setup() {
    const pill = fakePill();
    const clock = fakeClock();
    const target = fakeTarget();
    const indicator = createSaveProgressIndicator({
        pill, target, now: clock.now, schedule: clock.schedule, cancel: clock.cancel,
    });
    return { pill, clock, target, indicator };
}

test('each commit kind renders its short label with the current percent', () => {
    const { pill, target } = setup();

    target.emit({ pending: 1, primary: { kind: 'payload', percent: 12 } });
    assert.equal(pill.state.text, 'savechat 12%');

    target.emit({ pending: 1, primary: { kind: 'payload', percent: 100 } });
    assert.equal(pill.state.text, 'savechat 100%');

    target.emit({ pending: 1, primary: { kind: 'metadata', percent: 100 } });
    assert.equal(pill.state.text, 'savemeta 100%');

    target.emit({ pending: 1, primary: { kind: 'metadataExtension', percent: 40 } });
    assert.equal(pill.state.text, 'savemeta 40%');
});

test('generic save activity shows 数据保存中 and chat progress covers it', () => {
    const { pill, clock, target } = setup();

    target.emitActivity({ pending: 1 });
    assert.equal(pill.state.text, SAVE_PROGRESS_TEXT);
    assert.equal(pill.state.text, '数据保存中');

    target.emit({ pending: 1, primary: { kind: 'payload', percent: 53 } });
    assert.equal(pill.state.text, 'savechat 53%');

    target.emit({ pending: 1, primary: { kind: 'metadata', percent: 100 } });
    assert.equal(pill.state.text, 'savemeta 100%');

    target.emit({ pending: 0, primary: null });
    assert.equal(pill.state.text, SAVE_PROGRESS_TEXT, 'the generic hint remains underneath');

    target.emitActivity({ pending: 0 });
    clock.advance(SAVE_PROGRESS_SETTLE_MS);
    assert.equal(pill.state.text, SAVE_PROGRESS_TEXT);

    clock.advance(SAVE_PROGRESS_MIN_VISIBLE_MS);
    assert.equal(pill.state.hides, 1);
});

test('generic save activity does not replace an active chat progress label', () => {
    const { pill, target } = setup();

    target.emit({ pending: 1, primary: { kind: 'payload', percent: 40 } });
    target.emitActivity({ pending: 1 });
    assert.equal(pill.state.text, 'savechat 40%');

    target.emitActivity({ pending: 0 });
    assert.equal(pill.state.text, 'savechat 40%');

    target.emit({ pending: 1, primary: { kind: 'payload', percent: 80 } });
    assert.equal(pill.state.text, 'savechat 80%');
});

test('the pill outlives the queue by the settle delay and a minimum visible time', () => {
    const { pill, clock, target } = setup();

    target.emit({ pending: 1, primary: { kind: 'payload', percent: 100 } });
    clock.advance(50);
    target.emit({ pending: 0, primary: null });
    assert.equal(pill.state.text, 'savechat 100%', 'settle delay keeps the line up');

    clock.advance(SAVE_PROGRESS_SETTLE_MS);
    assert.equal(pill.state.text, 'savechat 100%', 'minimum visible time still holds it');

    clock.advance(SAVE_PROGRESS_MIN_VISIBLE_MS);
    assert.equal(pill.state.hides, 1, 'the pill is removed once both delays elapsed');
});

test('consecutive writes bridge instead of hiding the pill twice', () => {
    const { pill, clock, target } = setup();

    target.emit({ pending: 1, primary: { kind: 'payload', percent: 100 } });
    clock.advance(200);
    target.emit({ pending: 0, primary: null });
    clock.advance(SAVE_PROGRESS_SETTLE_MS / 2);
    target.emit({ pending: 1, primary: { kind: 'metadata', percent: 0 } });
    assert.equal(pill.state.text, 'savemeta 0%');
    assert.equal(pill.state.hides, 0, 'the pill never blinked out');

    clock.advance(10);
    target.emit({ pending: 1, primary: { kind: 'metadata', percent: 100 } });
    clock.advance(SAVE_PROGRESS_SETTLE_MS + SAVE_PROGRESS_MIN_VISIBLE_MS);
    target.emit({ pending: 0, primary: null });
    clock.advance(SAVE_PROGRESS_SETTLE_MS + SAVE_PROGRESS_MIN_VISIBLE_MS);
    assert.equal(pill.state.hides, 1);
});

test('the pill is re-created once startup has removed it', () => {
    /** @type {Map<string, any>} */
    const nodes = new Map();
    globalThis.HTMLDivElement = class {
        constructor() { this.id = ''; this.textContent = ''; this.style = {}; }
        remove() { nodes.delete(this.id); }
    };
    globalThis.document = {
        body: { appendChild: node => { nodes.set(node.id, node); } },
        createElement: () => new globalThis.HTMLDivElement(),
        getElementById: id => nodes.get(id) ?? null,
    };

    const pill = createSaveStatusPill();
    pill.show('savechat 53%');
    assert.equal(nodes.get('tt-startup-status-overlay')?.textContent, 'savechat 53%');

    pill.show('savechat 100%');
    assert.equal(nodes.get('tt-startup-status-overlay')?.textContent, 'savechat 100%');

    pill.hide();
    assert.equal(nodes.get('tt-startup-status-overlay'), undefined);
});

test('a save status yields to a pill startup still owns', () => {
    /** @type {Map<string, any>} */
    const nodes = new Map();
    globalThis.HTMLDivElement = class {
        constructor() { this.id = ''; this.textContent = ''; this.style = {}; }
        remove() { nodes.delete(this.id); }
    };
    globalThis.document = {
        body: { appendChild: node => { nodes.set(node.id, node); } },
        createElement: () => new globalThis.HTMLDivElement(),
        getElementById: id => nodes.get(id) ?? null,
    };

    const startupPill = new globalThis.HTMLDivElement();
    startupPill.id = 'tt-startup-status-overlay';
    startupPill.textContent = 'Starting: loading core data…';
    nodes.set(startupPill.id, startupPill);

    const pill = createSaveStatusPill();
    pill.show('savechat 53%');
    assert.equal(startupPill.textContent, 'Starting: loading core data…', 'the startup line is untouched');

    // Startup finishes and removes it; the save status takes the line over.
    startupPill.remove();
    pill.show('savechat 60%');
    assert.equal(nodes.get('tt-startup-status-overlay')?.textContent, 'savechat 60%');
});
