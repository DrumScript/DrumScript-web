"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { runModule, workerContext } = require("./helpers");

const ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort.all.min.mjs";
const DEMUCS_URL = "https://cdn.jsdelivr.net/npm/demucs-web@1.0.2/src/index.js";
const MP3_URL = "https://cdn.jsdelivr.net/npm/wasm-media-encoders@0.7.0/+esm";
const MODEL_URL = "https://example.test/htdemucs.onnx";
const FRAMES = 8;

function fakeCaches() {
  const store = new Map();
  return {
    store,
    async open() {
      return {
        match: async (url) => (store.has(url) ? new Response(store.get(url)) : undefined),
        put: async (url, response) => store.set(url, new Uint8Array(await response.arrayBuffer())),
      };
    },
  };
}

function fakeFetch(log) {
  return async (url) => {
    log.push(url);
    const bytes = new Uint8Array(1000);
    let sent = false;
    return {
      ok: true,
      headers: { get: () => String(bytes.length) },
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: bytes };
          },
        }),
      },
    };
  };
}

function stem(value) {
  return { left: new Float32Array(FRAMES).fill(value), right: new Float32Array(FRAMES).fill(value) };
}

async function startWorker({ levels = { drums: 0.1, bass: 0.2, other: 0.3, vocals: 0.4 }, caches = fakeCaches(), gpu, fail } = {}) {
  const fetched = [];
  const sessions = [];
  const ort = { env: { wasm: {} } };
  class DemucsProcessor {
    constructor(options) {
      this.options = options;
      this.session = { released: false, release: async () => (this.session.released = true) };
      sessions.push(this);
    }
    async loadModel(buffer) {
      this.modelBytes = buffer.byteLength;
    }
    async separate() {
      if (fail) throw new Error(fail);
      this.options.onProgress({ progress: 1, currentSegment: 1, totalSegments: 1 });
      return { drums: stem(levels.drums), bass: stem(levels.bass), other: stem(levels.other), vocals: stem(levels.vocals) };
    }
  }
  const encoderLog = {};
  const mp3 = {
    createMp3Encoder: async () => ({
      configure: (config) => (encoderLog.config = config),
      encode: ([left]) => {
        encoderLog.firstSample = left[0];
        return new Uint8Array(left.length);
      },
      finalize: () => new Uint8Array(2),
    }),
  };
  const navigator = { hardwareConcurrency: 8 };
  if (gpu) navigator.gpu = { requestAdapter: async () => ({}) };
  const context = workerContext({ fetch: fakeFetch(fetched), caches, navigator, console: { ...console, warn() {}, error() {} } });
  await runModule("js/separate-worker.js", context, {
    [ORT_URL]: ort,
    [DEMUCS_URL]: { DemucsProcessor, CONSTANTS: { DEFAULT_MODEL_URL: MODEL_URL, SAMPLE_RATE: 44100 } },
    [MP3_URL]: mp3,
  });
  const separate = async (target, format = "wav") => {
    await context.self.onmessage({ data: { action: "separate", left: new Float32Array(FRAMES), right: new Float32Array(FRAMES), format, target } });
    return context.messages.map((m) => m.message).filter((m) => m.type === "result" || m.type === "error").at(-1);
  };
  return { context, separate, fetched, sessions, ort, caches, encoderLog };
}

async function firstSample(blob) {
  const view = new DataView(await blob.arrayBuffer());
  return { left: view.getInt16(44, true), right: view.getInt16(46, true), frames: (view.byteLength - 44) / 4 };
}

test("the worker reports ready once its imports have loaded", async () => {
  const worker = await startWorker();
  assert.equal(worker.context.messages[0].message.type, "ready");
});

test("drums: the stem is the drums and the backing track is bass, other and vocals", async () => {
  const worker = await startWorker();
  const result = await worker.separate("drums");
  assert.equal(result.type, "result");
  assert.equal(result.info.target, "drums");
  assert.equal((await firstSample(result.stemBlob)).left, Math.trunc(0.1 * 0x7fff));
  const backing = await firstSample(result.backingBlob);
  assert.equal(backing.left, Math.trunc(Math.fround(Math.fround(0.2 + 0.3) + 0.4) * 0x7fff));
  assert.equal(backing.frames, FRAMES);
});

test("bass: the stem is the bass and the backing track is drums, other and vocals", async () => {
  const worker = await startWorker();
  const result = await worker.separate("bass");
  assert.equal(result.info.target, "bass");
  assert.equal((await firstSample(result.stemBlob)).left, Math.trunc(Math.fround(0.2) * 0x7fff));
  const backing = await firstSample(result.backingBlob);
  assert.equal(backing.left, Math.trunc(Math.fround(Math.fround(Math.fround(0.1) + Math.fround(0.3)) + Math.fround(0.4)) * 0x7fff));
});

test("an unknown target falls back to drums", async () => {
  const worker = await startWorker();
  const result = await worker.separate("vocals");
  assert.equal(result.info.target, "drums");
});

test("outputs that would clip are both turned down by the same amount", async () => {
  const worker = await startWorker({ levels: { drums: 0.5, bass: 0.6, other: 0.6, vocals: 0.8 } });
  const result = await worker.separate("drums");
  const peak = 0.6 + 0.6 + 0.8;
  const gain = 0.99 / Math.fround(Math.fround(Math.fround(0.6) + Math.fround(0.6)) + Math.fround(0.8));
  assert.ok(result.info.gainDb < 0);
  assert.ok(Math.abs(result.info.gainDb - 20 * Math.log10(0.99 / peak)) < 1e-4);
  const backing = await firstSample(result.backingBlob);
  const drums = await firstSample(result.stemBlob);
  assert.ok(Math.abs(backing.left - 0.99 * 0x7fff) <= 2);
  assert.ok(Math.abs(drums.left - Math.fround(0.5) * gain * 0x7fff) <= 2);
});

test("outputs that do not clip keep their level", async () => {
  const worker = await startWorker();
  const result = await worker.separate("drums");
  assert.equal(result.info.gainDb, 0);
});

test("the model is downloaded once and then loaded from the browser cache", async () => {
  const caches = fakeCaches();
  const first = await startWorker({ caches });
  const r1 = await first.separate("drums");
  assert.deepEqual(first.fetched, [MODEL_URL]);
  assert.equal(r1.info.fromCache, false);
  assert.ok(caches.store.has(MODEL_URL));

  const second = await startWorker({ caches });
  const r2 = await second.separate("bass");
  assert.deepEqual(second.fetched, []);
  assert.equal(r2.info.fromCache, true);
});

test("the model session is released before the results are sent", async () => {
  const worker = await startWorker();
  await worker.separate("drums");
  assert.equal(worker.sessions[0].session.released, true);
});

test("MP3 output uses the encoder at 320 kbps and returns audio/mpeg", async () => {
  const worker = await startWorker();
  const result = await worker.separate("bass", "mp3");
  assert.equal(result.stemBlob.type, "audio/mpeg");
  assert.equal(result.backingBlob.type, "audio/mpeg");
  assert.equal(worker.encoderLog.config.bitrate, 320);
  assert.equal(worker.encoderLog.config.channels, 2);
});

test("WebAssembly runs on one thread when the page is not cross-origin isolated", async () => {
  const worker = await startWorker();
  const result = await worker.separate("drums");
  assert.equal(worker.ort.env.wasm.numThreads, 1);
  assert.equal(result.info.backend, "WebAssembly (1 thread)");
});

test("WebGPU is used first when an adapter is available", async () => {
  const worker = await startWorker({ gpu: true });
  const result = await worker.separate("drums");
  assert.equal(result.info.backend, "WebGPU");
  assert.deepEqual([...worker.sessions[0].options.sessionOptions.executionProviders], ["webgpu", "wasm"]);
});

test("an error during separation is returned as an error message", async () => {
  const worker = await startWorker({ fail: "out of memory" });
  const result = await worker.separate("drums");
  assert.equal(result.type, "error");
  assert.equal(result.message, "out of memory");
});
