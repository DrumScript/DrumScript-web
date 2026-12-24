// js/feature-detect.js
// ---------------------------------------------------------------
// Async capability checks so the UI can warn about missing
// browser features before the user tries anything.
//
// For v1 we only need: Web Workers, AudioContext, WASM (Pyodide).
// WebGPU / SharedArrayBuffer are checked but not required until
// the Demucs (stem separation) features land post-v1.
// ---------------------------------------------------------------

"use strict";

/**
 * Run all capability checks and return an object describing
 * what this browser supports.
 *
 * @returns {Promise<Object>}
 */
async function detectCapabilities() {
  const caps = {
    workers: typeof Worker !== "undefined",
    audioContext: !!(
      window.AudioContext || window.webkitAudioContext
    ),
    offlineAudioContext: typeof OfflineAudioContext !== "undefined",
    wasm:
      typeof WebAssembly === "object" &&
      typeof WebAssembly.instantiate === "function",
    sharedArrayBuffer:
      typeof SharedArrayBuffer !== "undefined",
    webgpu: false,
  };

  // WebGPU -- only relevant post-v1 for ONNX Demucs
  if (navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      caps.webgpu = !!adapter;
    } catch (_) {
      // requestAdapter can throw in some browsers
    }
  }

  return caps;
}

/**
 * Return a human-readable warning string if any feature
 * required by v1 is missing.  Returns null if everything is fine.
 *
 * @param {Object} caps  Output of detectCapabilities().
 * @returns {string|null}
 */
function capabilityWarning(caps) {
  const missing = [];

  if (!caps.workers) {
    missing.push("Web Workers");
  }
  if (!caps.audioContext) {
    missing.push("Web Audio API");
  }
  if (!caps.wasm) {
    missing.push("WebAssembly");
  }
  if (!caps.offlineAudioContext) {
    missing.push("OfflineAudioContext");
  }

  if (missing.length === 0) return null;

  // Previous version:
  // return (
  //   "Your browser is missing: " +
  //   missing.join(", ") +
  //   ". DrumScript Web needs these to work. " +
  //   "Try a recent version of Chrome, Firefox, or Edge."
  // );
  return (
    "Your browser is missing: " +
    missing.join(", ") +
    ". DrumScript-web needs these to work. " +
    "Try a recent version of Chrome, Edge, Firefox or Safari."
  );
}
