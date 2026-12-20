"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage } = require("./helpers");

function pageWith(globals) {
  const page = loadPage("index.html", {
    beforeScripts(window) {
      Object.assign(window, globals);
    },
  });
  page.runScript("js/feature-detect.js");
  return page.window;
}

const ALL_PRESENT = {
  Worker: function Worker() {},
  AudioContext: function AudioContext() {},
  OfflineAudioContext: function OfflineAudioContext() {},
};

test("detectCapabilities reports the features the browser has", async () => {
  const window = pageWith(ALL_PRESENT);
  const caps = await window.detectCapabilities();
  assert.equal(caps.workers, true);
  assert.equal(caps.audioContext, true);
  assert.equal(caps.offlineAudioContext, true);
  assert.equal(caps.wasm, true);
  assert.equal(caps.webgpu, false);
});

test("detectCapabilities reports WebGPU when an adapter is available", async () => {
  const window = pageWith(ALL_PRESENT);
  Object.defineProperty(window.navigator, "gpu", { value: { requestAdapter: async () => ({}) } });
  const caps = await window.detectCapabilities();
  assert.equal(caps.webgpu, true);
});

test("detectCapabilities does not throw when the WebGPU adapter request fails", async () => {
  const window = pageWith(ALL_PRESENT);
  Object.defineProperty(window.navigator, "gpu", {
    value: {
      requestAdapter: async () => {
        throw new Error("blocked");
      },
    },
  });
  const caps = await window.detectCapabilities();
  assert.equal(caps.webgpu, false);
});

test("capabilityWarning returns null when nothing required is missing", () => {
  const window = pageWith(ALL_PRESENT);
  const caps = { workers: true, audioContext: true, offlineAudioContext: true, wasm: true };
  assert.equal(window.capabilityWarning(caps), null);
});

test("capabilityWarning names every missing feature and the supported browsers", () => {
  const window = pageWith(ALL_PRESENT);
  const caps = { workers: false, audioContext: true, offlineAudioContext: false, wasm: true };
  const message = window.capabilityWarning(caps);
  assert.match(message, /Web Workers/);
  assert.match(message, /OfflineAudioContext/);
  assert.doesNotMatch(message, /WebAssembly/);
  assert.match(message, /DrumScript-web/);
  assert.match(message, /Chrome, Edge, Firefox or Safari/);
});
