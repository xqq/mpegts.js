const assert = require('node:assert/strict');
const test = require('node:test');
const loadSource = require('./helpers/load-source.cjs');

function createHarness() {
    let now = 0;
    let nextTimerId = 1;
    const timers = new Map();
    const listeners = new Map();
    const window = {
        setTimeout(callback, delay) {
            const id = nextTimerId++;
            timers.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) {
            timers.delete(id);
        }
    };
    const SeekingHandler = loadSource({
        navigator: { userAgent: '' },
        self: { performance: { now: () => now } },
        window
    })('player/seeking-handler.ts').default;

    const media = {
        currentTime: 10,
        buffered: { length: 0, start() { return 0; }, end() { return 0; } },
        addEventListener(name, listener) { listeners.set(name, listener); },
        removeEventListener(name, listener) {
            if (listeners.get(name) === listener) {
                listeners.delete(name);
            }
        }
    };
    const unbufferedSeeks = [];
    const handler = new SeekingHandler(
        { accurateSeek: false },
        media,
        (milliseconds) => unbufferedSeeks.push(milliseconds)
    );

    return {
        handler,
        unbufferedSeeks,
        timers,
        listeners,
        setNow(value) {
            now = value;
        },
        dispatchSeeking() {
            const listener = listeners.get('seeking');
            assert.ok(listener);
            listener({ type: 'seeking' });
        },
        runTimer(id) {
            const timer = timers.get(id);
            assert.ok(timer, `timer ${id} should exist`);
            timers.delete(id);
            timer.callback();
        }
    };
}

test('destroy cancels a pending unbuffered seeking poll and ignores stale ticks', () => {
    const h = createHarness();
    h.dispatchSeeking();
    assert.equal(h.timers.size, 1);
    const staleCallback = h.timers.values().next().value.callback;

    h.handler.destroy();

    assert.equal(h.timers.size, 0);
    assert.equal(h.handler._poll_timer_handle, null);
    assert.equal(h.handler._seek_request_record_clocktime, null);
    assert.equal(h.listeners.size, 0);

    assert.doesNotThrow(() => staleCallback());
    assert.deepEqual(h.unbufferedSeeks, []);
    assert.equal(h.timers.size, 0);
});

test('new seeking events replace the pending poll and reschedule until settled', () => {
    const h = createHarness();
    h.dispatchSeeking();
    const firstId = h.timers.keys().next().value;
    h.setNow(20);
    h.dispatchSeeking();

    assert.equal(h.timers.size, 1);
    assert.equal(h.timers.has(firstId), false);
    const secondId = h.timers.keys().next().value;

    h.setNow(60);
    h.runTimer(secondId);
    assert.equal(h.timers.size, 1);
    const thirdId = h.timers.keys().next().value;
    assert.notEqual(thirdId, secondId);

    h.setNow(120);
    h.runTimer(thirdId);
    assert.deepEqual(h.unbufferedSeeks, [10000]);
    assert.equal(h.timers.size, 0);
    assert.equal(h.handler._seek_request_record_clocktime, null);
});

test('destroy cancels a seeking poll rescheduled after a tick', () => {
    const h = createHarness();
    h.dispatchSeeking();
    const firstId = h.timers.keys().next().value;
    h.setNow(60);
    h.runTimer(firstId);
    assert.equal(h.timers.size, 1);

    h.handler.destroy();
    assert.equal(h.timers.size, 0);
    assert.equal(h.handler._poll_timer_handle, null);
});
