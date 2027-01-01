const assert = require('node:assert/strict');
const test = require('node:test');
const loadSource = require('./helpers/load-source.cjs');

class DummyLoader {
    constructor(seekHandler, config) {
        this.seekHandler = seekHandler;
        this.config = config;
    }
}

function createController(config = {}) {
    const IOController = loadSource({ self: { performance: { now: () => 0 } } })('io/io-controller.js').default;
    const controller = new IOController(
        { url: 'http://example.com/test.ts' },
        { seekType: 'range', customLoader: DummyLoader, ...config }
    );
    // open() normally initializes the range before chunks arrive
    controller._currentRange = { from: 0, to: -1 };
    return controller;
}

function bytes(start, length) {
    const buffer = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        buffer[i] = (start + i) & 0xff;
    }
    return buffer;
}

test('stash buffer allocation is deferred until a chunk needs stashing', () => {
    const controller = createController({ enableStashBuffer: false });
    assert.equal(controller._stashBuffer, null);
    assert.equal(controller._bufferSize, 64 * 1024);

    controller.onDataArrival = () => 0;
    controller._onLoaderChunkArrival(new ArrayBuffer(4), 0, 4);

    assert.equal(controller._stashBuffer.byteLength, 64 * 1024);
    assert.equal(controller._stashUsed, 4);
});

test('disabled stash starts at stashInitialSize and grows while preserving bytes', () => {
    const controller = createController({ enableStashBuffer: false, stashInitialSize: 16 });
    const consumePlan = [4, 10, 1000];
    let dispatch = 0;
    const delivered = [];
    controller.onDataArrival = (chunks, byteStart) => {
        const buffer = new Uint8Array(chunks);
        const consumed = Math.min(buffer.byteLength, consumePlan[dispatch++]);
        delivered.push({ byteStart, bytes: Array.from(buffer.subarray(0, consumed)) });
        return consumed;
    };

    const input = [];
    let byteStart = 0;
    for (const chunk of [bytes(0, 10), bytes(10, 20), bytes(30, 25)]) {
        input.push(...chunk);
        controller._onLoaderChunkArrival(chunk.buffer, byteStart, chunk.byteLength);
        byteStart += chunk.byteLength;
        if (input.length === 10) {
            assert.equal(controller._stashBuffer.byteLength, 16);
        }
    }

    assert.ok(controller._bufferSize > 16);
    assert.deepEqual(delivered.map((entry) => entry.byteStart), [0, 4, 14]);
    assert.deepEqual(delivered.flatMap((entry) => entry.bytes), input);
    assert.equal(controller._stashUsed, 0);
});

test('disabled stash expands before storing a first chunk that does not fit', () => {
    const controller = createController({ enableStashBuffer: false, stashInitialSize: 16 });
    const chunk = bytes(0, 100);

    controller.onDataArrival = () => 0;
    controller._onLoaderChunkArrival(chunk.buffer, 0, chunk.byteLength);

    assert.equal(controller._stashBuffer.byteLength, 16 + 1024 * 1024);
    assert.equal(controller._bufferSize, 16 + 1024 * 1024);
    assert.equal(controller._stashUsed, 100);

    const flushed = [];
    controller.onDataArrival = (chunks, byteStart) => {
        flushed.push({ byteStart, bytes: Array.from(new Uint8Array(chunks)) });
        return chunks.byteLength;
    };
    controller._flushStashBuffer(true);

    assert.equal(controller._stashUsed, 0);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].byteStart, 0);
    assert.deepEqual(flushed[0].bytes, Array.from(chunk));
});

test('enabled stash keeps the 3MB minimum allocation on first chunk', () => {
    const controller = createController({ stashInitialSize: 16 });
    assert.equal(controller._stashBuffer, null);
    assert.equal(controller._bufferSize, 3 * 1024 * 1024);

    controller.onDataArrival = () => 0;
    controller._onLoaderChunkArrival(new ArrayBuffer(8), 0, 8);

    assert.equal(controller._stashBuffer.byteLength, 3 * 1024 * 1024);
    assert.equal(controller._stashUsed, 8);
});
