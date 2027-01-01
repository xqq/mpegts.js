const assert = require('node:assert/strict');
const test = require('node:test');
const loadSource = require('./helpers/load-source.cjs');

const chrome = 'Mozilla/5.0 AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';

function createWorkerHarness() {
    const events = [];

    class FakeMSEController {
        constructor() {
            this.appendedInit = [];
            this.appendedMedia = [];
            this.endOfStreamCalls = 0;
            FakeMSEController.instances.push(this);
            events.push('mse.construct');
        }
        on() {}
        initialize() {}
        getHandle() {
            return {};
        }
        flush() {
            events.push('mse.flush');
        }
        appendInitSegment(segment) {
            this.appendedInit.push(segment);
            events.push('mse.appendInit');
        }
        appendMediaSegment(segment) {
            this.appendedMedia.push(segment);
            events.push('mse.appendMedia');
        }
        endOfStream() {
            this.endOfStreamCalls++;
            events.push('mse.endOfStream');
        }
        shutdown() {
            events.push('mse.shutdown');
        }
        destroy() {
            events.push('mse.destroy');
        }
    }
    FakeMSEController.instances = [];

    class FakeTransmuxer {
        constructor() {
            this.handlers = new Map();
            this.closed = false;
            this.destroyed = false;
            FakeTransmuxer.instances.push(this);
            events.push('transmuxer.construct');
        }
        on(event, handler) {
            this.handlers.set(event, handler);
        }
        open() {
            events.push('transmuxer.open');
        }
        close() {
            this.closed = true;
            events.push('transmuxer.close');
        }
        destroy() {
            this.destroyed = true;
            events.push('transmuxer.destroy');
        }
        pause() {}
        resume() {}
        seek() {}
        emit(event, ...args) {
            const handler = this.handlers.get(event);
            if (handler) {
                return handler(...args);
            }
        }
    }
    FakeTransmuxer.instances = [];

    const listeners = [];
    const posted = [];
    const workerSelf = {
        addEventListener(type, listener) {
            if (type === 'message') {
                listeners.push(listener);
            }
        },
        postMessage(message) {
            posted.push(message);
        }
    };
    const globals = { navigator: { userAgent: '' }, self: workerSelf };
    const PlayerEngineWorker = loadSource(globals, {
        'core/mse-controller.js': { __esModule: true, default: FakeMSEController },
        'core/transmuxer.js': { __esModule: true, default: FakeTransmuxer }
    })('player/player-engine-worker.ts').default;
    const TransmuxingEvents = loadSource(globals)('core/transmuxing-events.ts').default;

    PlayerEngineWorker(workerSelf);
    function send(data) {
        for (const listener of listeners.slice()) {
            listener({ data });
        }
    }

    send({ cmd: 'init', media_data_source: { url: 'http://example.com/test.ts' }, config: {} });
    send({ cmd: 'initialize_mse' });
    send({ cmd: 'load' });

    return {
        events,
        posted,
        send,
        TransmuxingEvents,
        transmuxer: FakeTransmuxer.instances[0],
        mse: FakeMSEController.instances[0]
    };
}

test('worker tears down the transmuxer before shutting down MSE', () => {
    const h = createWorkerHarness();
    h.events.length = 0;

    h.send({ cmd: 'shutdown_mse' });

    assert.ok(h.transmuxer.closed);
    assert.ok(h.transmuxer.destroyed);
    const closeIndex = h.events.indexOf('transmuxer.close');
    const destroyIndex = h.events.indexOf('transmuxer.destroy');
    const shutdownIndex = h.events.indexOf('mse.shutdown');
    const mseDestroyIndex = h.events.indexOf('mse.destroy');
    assert.ok(closeIndex >= 0);
    assert.ok(destroyIndex > closeIndex);
    assert.ok(shutdownIndex > destroyIndex);
    assert.ok(mseDestroyIndex > shutdownIndex);
});

test('worker drops late segments after MSE shutdown', () => {
    const h = createWorkerHarness();
    const { INIT_SEGMENT, MEDIA_SEGMENT, LOADING_COMPLETE } = h.TransmuxingEvents;

    h.transmuxer.emit(MEDIA_SEGMENT, 'video', { type: 'video', info: { endDts: 1 } });
    assert.equal(h.mse.appendedMedia.length, 1);
    h.mse.appendedMedia.length = 0;

    h.send({ cmd: 'shutdown_mse' });
    const postedBefore = h.posted.length;
    assert.doesNotThrow(() => {
        h.transmuxer.emit(INIT_SEGMENT, 'video', { type: 'video', data: new Uint8Array([1]) });
        h.transmuxer.emit(MEDIA_SEGMENT, 'video', { type: 'video', info: { endDts: 1000 } });
        h.transmuxer.emit(LOADING_COMPLETE);
    });
    assert.equal(h.mse.appendedInit.length, 0);
    assert.equal(h.mse.appendedMedia.length, 0);
    assert.equal(h.mse.endOfStreamCalls, 0);
    assert.equal(h.posted.length, postedBefore);
});

function createMSEController() {
    const MSEController = loadSource({ navigator: { userAgent: chrome }, self: {} })('core/mse-controller.js').default;
    const instance = new MSEController({
        isLive: false,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 10,
        autoCleanupMinBackwardDuration: 5
    });
    instance._mediaSource = { readyState: 'open' };
    instance._mediaElementProxy = { getCurrentTime: () => 100, getReadyState: () => 1 };
    return instance;
}

function sourceBuffer(ranges = []) {
    return {
        removed: [],
        updating: false,
        abort() {},
        appendBuffer() {},
        remove(start, end) {
            this.removed.push([start, end]);
        },
        get buffered() {
            return {
                length: ranges.length,
                start: index => ranges[index][0],
                end: index => ranges[index][1]
            };
        }
    };
}

function throwingBufferedSourceBuffer() {
    const buffer = sourceBuffer();
    Object.defineProperty(buffer, 'buffered', {
        get() {
            throw Object.assign(new Error('Worker MediaSource attachment is closing'), { name: 'InvalidStateError' });
        }
    });
    return buffer;
}

test('cleanup check treats an InvalidStateError buffered read as no ranges', () => {
    const mse = createMSEController();
    mse._sourceBuffers.video = throwingBufferedSourceBuffer();

    assert.equal(mse._needCleanupSourceBuffer(), false);
});

test('cleanup check continues with other tracks when buffered read is invalid', () => {
    const mse = createMSEController();
    mse._sourceBuffers.video = throwingBufferedSourceBuffer();
    mse._sourceBuffers.audio = sourceBuffer([[0, 50]]);

    assert.equal(mse._needCleanupSourceBuffer(), true);
});

test('cleanup removal skips invalid buffered read and cleans other tracks', () => {
    const mse = createMSEController();
    mse._sourceBuffers.video = throwingBufferedSourceBuffer();
    const audio = sourceBuffer([[0, 50]]);
    mse._sourceBuffers.audio = audio;

    assert.doesNotThrow(() => mse._doCleanupSourceBuffer());
    assert.deepEqual(audio.removed, [[0, 50]]);
    assert.equal(mse._pendingRemoveRanges.video.length, 0);
});

test('appendMediaSegment tolerates cleanup buffered read while closing', () => {
    const mse = createMSEController();
    const video = throwingBufferedSourceBuffer();
    video.updating = true;
    mse._sourceBuffers.video = video;

    assert.doesNotThrow(() => {
        mse.appendMediaSegment({ type: 'video', data: new Uint8Array([1]) });
    });
    assert.equal(mse._pendingSegments.video.length, 1);
});

test('range removal drops pending ranges when SourceBuffer remove throws', () => {
    const mse = createMSEController();
    const video = sourceBuffer();
    video.remove = () => {
        throw Object.assign(new Error('Worker MediaSource attachment is closing'), { name: 'InvalidStateError' });
    };
    mse._sourceBuffers.video = video;
    mse._pendingRemoveRanges.video.push({ start: 0, end: 1 }, { start: 2, end: 3 });

    assert.doesNotThrow(() => mse._doRemoveRanges());
    assert.equal(mse._pendingRemoveRanges.video.length, 0);
});
