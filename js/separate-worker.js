/* ============================================================
   DrumScript-web -- separate-worker.js
   Module Web Worker that runs Demucs v4 (htdemucs) separation
   with demucs-web + ONNX Runtime Web, off the main thread so the
   page stays responsive (the WASM backend can take minutes).

   Messages in:
     { action: "separate", left: Float32Array, right: Float32Array,
       format: "wav" | "mp3", target: "drums" | "bass" }
   Messages out:
     { type: "status", message }
     { type: "progress", fraction }
     { type: "result", stemBlob, backingBlob, info }
     { type: "error", message }
   ============================================================ */

// Pinned versions. onnxruntime-web 1.21.0 is the version the
// demucs-web demo itself loads, so this pairing is known to work.
const ORT_VERSION = "1.21.0";
const DEMUCS_WEB_VERSION = "1.0.2";
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;

const ort = await import(`${ORT_BASE}ort.all.min.mjs`);
const { DemucsProcessor, CONSTANTS } = await import(
  `https://cdn.jsdelivr.net/npm/demucs-web@${DEMUCS_WEB_VERSION}/src/index.js`
);

const MODEL_URL = CONSTANTS.DEFAULT_MODEL_URL;
const MODEL_CACHE_NAME = "drumscript-models-v1";

let processor = null;   // created once per worker
let backendLabel = "";

function status(message) {
  self.postMessage({ type: "status", message });
}

function progress(fraction) {
  self.postMessage({ type: "progress", fraction });
}

// ------------------------------------------------------------------
// Backend choice
// ------------------------------------------------------------------
async function pickBackend() {
  // Multi-threaded WASM needs SharedArrayBuffer, which needs the page
  // to be cross-origin isolated (COOP/COEP headers). GitHub Pages cannot
  // set those, so use 1 thread when not isolated. WebGPU does not need it.
  ort.env.wasm.wasmPaths = ORT_BASE;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? (navigator.hardwareConcurrency || 4) : 1;

  let hasWebGPU = false;
  if ("gpu" in navigator) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      hasWebGPU = Boolean(adapter);
    } catch (err) {
      console.warn("[separate-worker] WebGPU adapter request failed", err);
    }
  }

  if (hasWebGPU) {
    ort.env.webgpu = ort.env.webgpu || {};
    ort.env.webgpu.powerPreference = "high-performance";
    backendLabel = "WebGPU";
    return ["webgpu", "wasm"];
  }
  const threads = ort.env.wasm.numThreads;
  backendLabel = `WebAssembly (${threads} thread${threads === 1 ? "" : "s"})`;
  return ["wasm"];
}

// ------------------------------------------------------------------
// Model download with progress + Cache API (so it downloads once)
// ------------------------------------------------------------------
async function loadModelBuffer() {
  let cache = null;
  try {
    cache = await caches.open(MODEL_CACHE_NAME);
    const hit = await cache.match(MODEL_URL);
    if (hit) {
      status("Loading model from browser cache...");
      return { buffer: await hit.arrayBuffer(), fromCache: true };
    }
  } catch (err) {
    console.warn("[separate-worker] Cache API unavailable, downloading without caching", err);
    cache = null;
  }

  const response = await fetch(MODEL_URL);
  if (!response.ok) {
    throw new Error(`Model download failed: HTTP ${response.status}`);
  }

  const total = parseInt(response.headers.get("Content-Length") || "0", 10);
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    if (total) {
      progress(loaded / total);
      status(`Downloading model: ${(loaded / 1e6).toFixed(0)} / ${(total / 1e6).toFixed(0)} MB`);
    }
  }

  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  if (cache) {
    try {
      await cache.put(MODEL_URL, new Response(bytes, {
        headers: { "Content-Type": "application/octet-stream" },
      }));
    } catch (err) {
      console.warn("[separate-worker] Could not cache model (quota?)", err);
    }
  }
  return { buffer: bytes.buffer, fromCache: false };
}

async function ensureModel(info) {
  if (processor) {
    info.modelMs = 0;
    info.fromCache = true;
    return;
  }
  const providers = await pickBackend();
  status(`Loading model (backend: ${backendLabel})...`);
  const t0 = performance.now();
  const { buffer, fromCache } = await loadModelBuffer();
  const p = new DemucsProcessor({
    ort,
    sessionOptions: { executionProviders: providers },
    onProgress: ({ progress: fraction, currentSegment, totalSegments }) => {
      progress(fraction);
      status(`Separating: segment ${currentSegment} of ${totalSegments}`);
    },
  });
  status("Preparing model...");
  await p.loadModel(buffer);
  processor = p;
  info.modelMs = performance.now() - t0;
  info.fromCache = fromCache;
}

// ------------------------------------------------------------------
// Mixing
// ------------------------------------------------------------------
function mixStems(stems) {
  const length = stems[0].left.length;
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (const stem of stems) {
    for (let i = 0; i < length; i++) {
      left[i] += stem.left[i];
      right[i] += stem.right[i];
    }
  }
  return { left, right };
}

// Adds each extra stem into `target` in place and returns `target`.
// Avoids allocating a new pair of arrays for the mix.
function mixIntoFirst(target, extras) {
  const length = target.left.length;
  for (const stem of extras) {
    for (let i = 0; i < length; i++) {
      target.left[i] += stem.left[i];
      target.right[i] += stem.right[i];
    }
  }
  return target;
}

// ------------------------------------------------------------------
// Output encoding (WAV or MP3), with a shared gain to avoid clipping
// ------------------------------------------------------------------
// MP3 encoder: LAME compiled to WebAssembly. Loaded only when MP3 is chosen.
const MP3_ENCODER_URL = "https://cdn.jsdelivr.net/npm/wasm-media-encoders@0.7.0/+esm";
const MP3_BITRATE = 320;
const SAMPLE_RATE = CONSTANTS.SAMPLE_RATE;   // 44100
const HEADROOM = 0.99;                       // peak level after gain reduction
const ENCODE_CHUNK = SAMPLE_RATE * 10;       // 10 s per chunk

function peakOf(stem) {
  let p = 0;
  const { left, right } = stem;
  for (let i = 0; i < left.length; i++) {
    const a = Math.abs(left[i]);
    const b = Math.abs(right[i]);
    if (a > p) p = a;
    if (b > p) p = b;
  }
  return p;
}

// 16-bit PCM stereo WAV. `gain` keeps samples within [-1, 1];
// anything still outside is clipped as a safety net.
function encodeWav(stem, gain) {
  const { left, right } = stem;
  const numFrames = left.length;
  const bytesPerSample = 2;
  const blockAlign = 2 * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeString = (pos, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(pos + i, text.charCodeAt(i));
  };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);              // fmt chunk size
  view.setUint16(20, 1, true);               // PCM
  view.setUint16(22, 2, true);               // channels
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 8 * bytesPerSample, true);
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  let pos = 44;
  for (let i = 0; i < numFrames; i++) {
    const l = Math.max(-1, Math.min(1, left[i] * gain));
    const r = Math.max(-1, Math.min(1, right[i] * gain));
    view.setInt16(pos, l < 0 ? l * 0x8000 : l * 0x7fff, true);
    view.setInt16(pos + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
    pos += 4;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

// MP3, constant 320 kbps, encoded in 10 s chunks to limit memory.
async function encodeMp3(stem, gain) {
  const { createMp3Encoder } = await import(MP3_ENCODER_URL);
  const encoder = await createMp3Encoder();
  encoder.configure({ sampleRate: SAMPLE_RATE, channels: 2, bitrate: MP3_BITRATE });

  const { left, right } = stem;
  const chunkL = new Float32Array(ENCODE_CHUNK);
  const chunkR = new Float32Array(ENCODE_CHUNK);
  const parts = [];
  for (let start = 0; start < left.length; start += ENCODE_CHUNK) {
    const n = Math.min(ENCODE_CHUNK, left.length - start);
    for (let i = 0; i < n; i++) {
      chunkL[i] = left[start + i] * gain;
      chunkR[i] = right[start + i] * gain;
    }
    // The returned bytes belong to the encoder, so copy them.
    parts.push(encoder.encode([chunkL.subarray(0, n), chunkR.subarray(0, n)]).slice());
  }
  parts.push(encoder.finalize().slice());
  return new Blob(parts, { type: "audio/mpeg" });
}

async function encodeStem(stem, gain, format) {
  return format === "mp3" ? encodeMp3(stem, gain) : encodeWav(stem, gain);
}

// ------------------------------------------------------------------
// Memory release
// ------------------------------------------------------------------
// Only frees memory owned by this worker (the ONNX Runtime session).
// It does not touch files, the browser cache or anything else.
async function releaseModel() {
  if (!processor) return;
  try {
    if (processor.session && typeof processor.session.release === "function") {
      await processor.session.release();
    }
  } catch (err) {
    console.warn("[separate-worker] session.release() failed", err);
  }
  processor = null;
}

// ------------------------------------------------------------------
// Message handler
// ------------------------------------------------------------------
self.onmessage = async (e) => {
  const { action, left, right } = e.data;
  // Output format chosen on the page: "wav" (default) or "mp3".
  const format = e.data.format === "mp3" ? "mp3" : "wav";
  const target = e.data.target === "bass" ? "bass" : "drums";
  if (action !== "separate") return;

  try {
    const info = {};
    await ensureModel(info);

    progress(0);
    status("Separating...");
    const t0 = performance.now();
    const stems = await processor.separate(left, right);
    info.separateMs = performance.now() - t0;
    info.backend = backendLabel;
    info.crossOriginIsolated = self.crossOriginIsolated;

    // Previous version (drums only):
    // const drums = stems.drums;
    // Previous version allocated a new pair of arrays for the backing
    // track (about 200 MB extra for a 10 minute song):
    // const backing = mixStems([stems.bass, stems.other, stems.vocals]);
    // Mix other + vocals into the bass arrays instead, then drop the
    // references to the other stems so they can be garbage collected.
    // const backing = mixIntoFirst(stems.bass, [stems.other, stems.vocals]);
    // stems.other = null;
    // stems.vocals = null;
    const keep = target === "bass" ? "drums" : "bass";
    const drums = stems[target];
    const backing = mixIntoFirst(stems[keep], [stems.other, stems.vocals]);
    stems.drums = null;
    stems.bass = null;
    stems.other = null;
    stems.vocals = null;

    // Previous version sent the raw Float32 stems to the page, which
    // then encoded them as 16-bit WAV (clipping any peaks above full
    // scale). Encoding now happens here instead, see below.
    // self.postMessage(
    //   { type: "result", drums, backing, info },
    //   [drums.left.buffer, drums.right.buffer, backing.left.buffer, backing.right.buffer],
    // );

    // Free the model session (WebGPU buffers / WASM memory) before
    // encoding, to lower peak memory. The page also terminates this
    // worker after each run, which releases everything.
    await releaseModel();

    // Avoid clipping: if either output goes above full scale, turn both
    // down by the same amount, so drums + backing still match the mix.
    const maxPeak = Math.max(peakOf(drums), peakOf(backing));
    const gain = maxPeak > 1 ? HEADROOM / maxPeak : 1;
    info.gainDb = 20 * Math.log10(gain);
    info.format = format;
    info.target = target;

    const t1 = performance.now();
    // status(`Encoding drum stem (${format.toUpperCase()})...`);
    status(`Encoding ${target} stem (${format.toUpperCase()})...`);
    const drumsBlob = await encodeStem(drums, gain, format);
    drums.left = null;
    drums.right = null;
    status(`Encoding backing track (${format.toUpperCase()})...`);
    const backingBlob = await encodeStem(backing, gain, format);
    backing.left = null;
    backing.right = null;
    info.encodeMs = performance.now() - t1;

    // self.postMessage({ type: "result", drumsBlob, backingBlob, info });
    self.postMessage({ type: "result", stemBlob: drumsBlob, backingBlob, info });
  } catch (err) {
    console.error("[separate-worker]", err);
    self.postMessage({ type: "error", message: err.message || String(err) });
  }
};

// Tell the page the imports finished and the worker is ready.
self.postMessage({ type: "ready" });
