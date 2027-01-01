const assert = require('node:assert/strict');
const test = require('node:test');
const loadSource = require('./helpers/load-source.cjs');

function createTimers() {
    let nextId = 1;
    const timers = new Map();
    return {
        timers,
        window: {
            setTimeout(callback, delay) {
                const id = nextId++;
                timers.set(id, { callback, delay });
                return id;
            },
            clearTimeout(id) {
                timers.delete(id);
            }
        },
        run(id) {
            const timer = timers.get(id);
            assert.ok(timer, `timer ${id} should exist`);
            timers.delete(id);
            timer.callback();
        }
    };
}

function createWorker() {
    return {
        posted: [],
        revoked: 0,
        terminated: 0,
        postMessage(message) {
            this.posted.push(message);
        },
        revokeObjectURL() {
            this.revoked++;
        },
        terminate() {
            this.terminated++;
        }
    };
}

function loadDedicatedEngine(timerScope) {
    return loadSource({
        navigator: { userAgent: '' },
        self: timerScope
    })('player/player-engine-dedicated-thread.ts').default;
}

function loadTransmuxer(timerScope) {
    return loadSource({
        navigator: { userAgent: '' },
        self: timerScope
    })('core/transmuxer.js').default;
}

function createDedicatedEngineInstance(worker) {
    return {
        _emitter: { emit() {}, removeAllListeners() {} },
        _worker: worker,
        _worker_destroying: false,
        _worker_destroy_timeout: null,
        _media_data_source: {},
        e: { onLoggingConfigChanged() {} },
        unload() {},
        detachMediaElement() {}
    };
}

function createTransmuxerInstance(worker) {
    return {
        _emitter: { removeAllListeners() {} },
        _worker: worker,
        _workerDestroying: false,
        _workerDestroyTimeout: null,
        e: { onLoggingConfigChanged() {} }
    };
}

test('dedicated player engine terminates a worker that ignores the destroy handshake', () => {
    const timers = createTimers();
    const Engine = loadDedicatedEngine(timers.window);
    const worker = createWorker();
    const instance = createDedicatedEngineInstance(worker);

    Engine.prototype.destroy.call(instance);

    assert.equal(worker.posted.length, 1);
    assert.equal(worker.posted[0].cmd, 'destroy');
    assert.equal(timers.timers.size, 1);
    const [timerId, timer] = timers.timers.entries().next().value;
    assert.equal(timer.delay, 2000);
    assert.equal(worker.revoked, 0);
    assert.equal(worker.terminated, 0);

    timers.run(timerId);

    assert.equal(worker.revoked, 1);
    assert.equal(worker.terminated, 1);
    assert.equal(instance._worker, null);
    assert.equal(instance._worker_destroy_timeout, null);
});

test('dedicated player engine clears the destroy fallback on a worker reply', () => {
    const timers = createTimers();
    const Engine = loadDedicatedEngine(timers.window);
    const worker = createWorker();
    const instance = createDedicatedEngineInstance(worker);

    Engine.prototype.destroy.call(instance);
    Engine.prototype._onWorkerMessage.call(instance, { data: { msg: 'destroyed' } });

    assert.equal(timers.timers.size, 0);
    assert.equal(worker.revoked, 1);
    assert.equal(worker.terminated, 1);
    assert.equal(instance._worker, null);
    assert.equal(instance._worker_destroying, false);
});

test('transmuxer terminates a worker that ignores the destroy handshake', () => {
    const timers = createTimers();
    const Transmuxer = loadTransmuxer(timers.window);
    const worker = createWorker();
    const instance = createTransmuxerInstance(worker);

    Transmuxer.prototype.destroy.call(instance);

    assert.equal(worker.posted.length, 1);
    assert.equal(worker.posted[0].cmd, 'destroy');
    assert.equal(timers.timers.size, 1);
    const [timerId, timer] = timers.timers.entries().next().value;
    assert.equal(timer.delay, 2000);
    assert.equal(worker.revoked, 0);
    assert.equal(worker.terminated, 0);

    timers.run(timerId);

    assert.equal(worker.revoked, 1);
    assert.equal(worker.terminated, 1);
    assert.equal(instance._worker, null);
    assert.equal(instance._workerDestroyTimeout, null);
});

test('transmuxer clears the destroy fallback on a worker reply', () => {
    const timers = createTimers();
    const Transmuxer = loadTransmuxer(timers.window);
    const worker = createWorker();
    const instance = createTransmuxerInstance(worker);

    Transmuxer.prototype.destroy.call(instance);
    Transmuxer.prototype._onWorkerMessage.call(instance, { data: { msg: 'destroyed' } });

    assert.equal(timers.timers.size, 0);
    assert.equal(worker.revoked, 1);
    assert.equal(worker.terminated, 1);
    assert.equal(instance._worker, null);
    assert.equal(instance._workerDestroying, false);
});
