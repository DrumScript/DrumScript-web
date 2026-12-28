// js/pyodide-worker.js
// ---------------------------------------------------------------
// Web Worker that loads Pyodide, installs DrumScript from PyPI,
// and exposes tempo detection + transcription to the main thread.
//
// Communication protocol (postMessage):
//   Main -> Worker:  { id, action, payload }
//   Worker -> Main:  { id, action, result }  or  { id, error }
//   Worker -> Main:  { type: "status", message }  (progress)
//   Worker -> Main:  { type: "ready", drumscriptVersion }   (init done)
// ---------------------------------------------------------------

"use strict";

// Pyodide CDN -- pinned to latest stable release
const PYODIDE_CDN =
  "https://cdn.jsdelivr.net/pyodide/v0.26.4/full/";

let pyodide = null;

// ------------------------------------------------------------------
// 1. Initialisation
// ------------------------------------------------------------------

async function initPyodide() {
  sendStatus("Loading Pyodide...");
  importScripts(PYODIDE_CDN + "pyodide.js");

  pyodide = await loadPyodide({
    indexURL: PYODIDE_CDN,
  });

  // Pre-load packages that Pyodide ships as built-in WASM wheels.
  // These are much faster than micropip because they are
  // pre-compiled to WebAssembly.
  sendStatus("Loading core scientific packages...");
  await pyodide.loadPackage([
    "numpy",
    "scipy",
    "scikit-learn",
    "pyyaml",
    "msgpack",
    "lzma",
    // reportlab's PDF canvas imports PIL; without it the
    // PDF step fails silently and no PDF is produced.
    "pillow",
  ]);

  // micropip for pure-Python wheels from PyPI
  await pyodide.loadPackage("micropip");
  const micropip = pyodide.pyimport("micropip");

  // Stub out compiled packages BEFORE installing anything.
  //
  // Many of DrumScript's deps (and their transitive deps)
  // include C extensions that cannot run in WASM. We stub
  // them in sys.modules so that pure-Python code which
  // imports them at module level does not crash.
  //
  // Stubs needed:
  //   - pydub (stem_splitter.py module-level import)
  //   - torch/torchaudio/demucs (stem separation, not in v1)
  //   - matplotlib (not needed in browser)
  //   - numba/llvmlite (librosa JIT; has fallback paths)
  //   - soundfile/cffi/_cffi_backend (C lib wrapper)
  //   - _soundfile_data (soundfile data package)
  sendStatus("Stubbing unavailable packages...");
  pyodide.runPython(`
import types, sys

_stub_names = [
    "pydub", "pydub.audio_segment",
    "torch", "torchaudio",
    "demucs", "demucs.pretrained", "demucs.apply",
    "matplotlib", "matplotlib.pyplot",
    "matplotlib.figure", "matplotlib.axes",
    "matplotlib.lines", "matplotlib.patches",
    "numba", "numba.core",
    "numba.core.decorators",
    "llvmlite", "llvmlite.binding",
    "soundfile", "_soundfile_data",
    "cffi", "_cffi_backend",
    "soxr",
]

for mod_name in _stub_names:
    if mod_name not in sys.modules:
        stub = types.ModuleType(mod_name)
        # pydub.AudioSegment needs to be an attribute
        if mod_name == "pydub":
            stub.AudioSegment = None
        # numba.core.decorators needs a jit no-op
        # music21 uses importlib.util.find_spec
        # which checks __spec__; a None value
        # raises ValueError.
        if mod_name.startswith("matplotlib"):
            from importlib.machinery import ModuleSpec
            stub.__spec__ = ModuleSpec(
                mod_name, None
            )
        if mod_name == "numba":
            stub.jit = lambda *a, **kw: (
                lambda fn: fn
            )
            stub.vectorize = lambda *a, **kw: (
                lambda fn: fn
            )
            stub.guvectorize = lambda *a, **kw: (
                lambda fn: fn
            )
            stub.prange = range
            stub.stencil = lambda *a, **kw: (
                lambda fn: fn
            )
        if mod_name == "numba.core":
            stub.types = types.ModuleType(
                "numba.core.types"
            )
        if mod_name == "numba.core.decorators":
            stub.jit = lambda *a, **kw: (
                lambda fn: fn
            )
        sys.modules[mod_name] = stub
  `);

  // Install remaining pure-Python wheels from PyPI.
  // Each uses deps=False to prevent micropip from pulling
  // compiled transitive dependencies (numba, llvmlite, etc.)
  // that have no WASM wheels and would hang or fail.
  //
  // We use runPythonAsync so that micropip.install() gets
  // proper Python keyword arguments. The JS proxy of
  // micropip does not reliably pass { deps: false } as
  // a keyword arg in all Pyodide versions.
  sendStatus("Installing Python dependencies...");

  // Install each dep one at a time with console logging
  // so we can see exactly where any hang occurs.
  const pipDeps = [
    "decorator",
    "lazy_loader",
    "audioread",
    "platformdirs",
    "pooch",
    "librosa",
    "six",
    "importlib-resources",
    "mido",
    "pretty-midi",
    // music21 imports these at module level. With deps=False
    // they are not pulled in, so the import fails and the
    // PDF step is skipped. Install them before music21.
    "certifi",
    "idna",
    "urllib3",
    "charset-normalizer",
    "requests",
    "more-itertools",
    "webcolors",
    "music21",
    "reportlab",
    "drumscript",
  ];

  for (const pkg of pipDeps) {
    sendStatus(`Installing ${pkg}...`);
    console.log(`[ds-worker] Installing ${pkg}...`);
    await pyodide.runPythonAsync(`
import micropip
await micropip.install("${pkg}", deps=False)
    `);
    console.log(`[ds-worker] Installed ${pkg}`);
  }

  // Verify import works -- wrapped in try/except so
  // any crash is visible in the console.
  sendStatus("Verifying drumscript import...");
  console.log("[ds-worker] Starting import drumscript...");
  await pyodide.runPythonAsync(`
import sys, traceback
try:
    import drumscript
    print("[ds-worker] import drumscript OK")
except Exception as e:
    traceback.print_exc()
    raise
  `);
  console.log("[ds-worker] import drumscript succeeded");

  // Patch librosa.util.abs2 for scipy/WASM compat.
  // Pyodide's scipy changed _cabs2 signature;
  // librosa's abs2 passes 2 args but WASM build
  // expects 1. Replace with a plain numpy version.
  pyodide.runPython(`
import numpy as np
import librosa.util.utils as _lu

def _abs2_compat(x, dtype=None):
    r = np.abs(x)
    r = r ** 2
    if dtype is not None:
        r = r.astype(dtype)
    return r

_lu.abs2 = _abs2_compat
import librosa.util
librosa.util.abs2 = _abs2_compat
  `);
  console.log("[ds-worker] patched librosa.util.abs2");

  // WASM-safe replacement for librosa.util.frame.
  //
  // librosa's frame() first builds a view with one frame per
  // SAMPLE, then keeps every hop_length-th frame. For a 60 s song
  // at 44100 Hz that temporary view is ~22 GB of virtual size.
  // 64-bit Python does not mind, but Pyodide's 32-bit numpy raises
  // "array is too big". This version builds the hop-strided view
  // directly (virtual size n_frames x frame_length). Values, shape
  // and strides are identical to librosa's, so DrumScript can run
  // on the full song exactly as the CLI does.
  pyodide.runPython(`
import numpy as np
from numpy.lib.stride_tricks import as_strided
import librosa.util
import librosa.util.utils as _lu
from librosa.util.exceptions import ParameterError

def _frame_wasm_safe(x, *, frame_length, hop_length, axis=-1, writeable=False, subok=False):
    x = np.array(x, copy=False, subok=subok)
    if x.shape[axis] < frame_length:
        raise ParameterError(f"Input is too short (n={x.shape[axis]:d}) for frame_length={frame_length:d}")
    if hop_length < 1:
        raise ParameterError(f"Invalid hop_length: {hop_length:d}")
    n_frames = 1 + (x.shape[axis] - frame_length) // hop_length
    out_shape = list(x.shape)
    out_shape[axis] = n_frames
    out_shape = tuple(out_shape) + (frame_length,)
    out_strides = list(x.strides)
    out_strides[axis] = x.strides[axis] * hop_length
    out_strides = tuple(out_strides) + (x.strides[axis],)
    xw = as_strided(x, strides=out_strides, shape=out_shape, subok=subok, writeable=writeable)
    target_axis = axis - 1 if axis < 0 else axis + 1
    return np.moveaxis(xw, -1, target_axis)

_lu.frame = _frame_wasm_safe
librosa.util.frame = _frame_wasm_safe
  `);
  console.log("[ds-worker] patched librosa.util.frame");

  let drumscriptVersion = null;
  try {
    drumscriptVersion = pyodide.runPython(`
from importlib.metadata import version as _ds_version
_ds_version("drumscript")
    `);
  } catch (err) {
    console.warn("[ds-worker] could not read the installed drumscript version", err);
  }

  sendStatus("Ready");
  // self.postMessage({ type: "ready" });
  self.postMessage({ type: "ready", drumscriptVersion });
}

// ------------------------------------------------------------------
// 2. Tempo detection
// ------------------------------------------------------------------

async function runTempo(audioArray, sr) {
  // Transfer the JS Float32Array into a Python numpy array
  // via Pyodide's type conversion.
  const pyResult = await pyodide.runPythonAsync(`
import numpy as np
import librosa
from drumscript.audio_processor.audio_loader import normalise_audio
from drumscript.notation_generator.constants import (
    SAMPLE_RATE, HOP_LENGTH,
)

audio_js = globals().get("_audio_data")
y = np.asarray(audio_js.to_py(), dtype=np.float32)
y = normalise_audio(y)

# # -------------------------------------------------
# # Chunked onset strength
# # -------------------------------------------------
# # WASM numpy uses 32-bit intp, so librosa's STFT
# # (as_strided) overflows on arrays longer than
# # ~3 seconds at 22050 Hz.
# #
# # Strategy: split the full audio into small
# # overlapping chunks, compute onset_strength on
# # each, stitch the envelopes together, then run
# # the tempogram on the combined envelope.
# # This gives full-song tempo with no WASM overflow.

# # Strategy: sample evenly across the full song.
# # Take N chunks of chunk_sec seconds, spaced
# # equally through the track. This captures tempo
# # changes throughout the song without exceeding
# # WASM memory limits.
# chunk_sec = 5
# num_chunks = 6
# max_total_sec = 120  # cap combined chunks at 2min

# total_samples = len(y)
# total_sec = total_samples / SAMPLE_RATE
# chunk_samples = chunk_sec * SAMPLE_RATE

# # If song is short enough, process it all
# if total_sec <= max_total_sec:
#     # Process whole song in chunks sequentially
#     positions = list(range(
#         0, total_samples - chunk_samples,
#         chunk_samples
#     ))
#     if not positions:
#         positions = [0]
# else:
#     # Spread chunks evenly across the song
#     # Avoid the very start (count-in) and end
#     margin = int(2 * SAMPLE_RATE)
#     usable_start = margin
#     usable_end = total_samples - chunk_samples - margin
#     if usable_end <= usable_start:
#         usable_start = 0
#         usable_end = total_samples - chunk_samples
#     if usable_end <= 0:
#         usable_end = total_samples - chunk_samples
#     step = max(
#         1,
#         (usable_end - usable_start) // num_chunks
#     )
#     positions = list(range(
#         usable_start, usable_end + 1, step
#     ))[:num_chunks]

# parts = []
# for pos in positions:
#     end = min(pos + chunk_samples, total_samples)
#     chunk = y[pos:end]
#     if len(chunk) < SAMPLE_RATE:
#         continue
#     oenv_chunk = librosa.onset.onset_strength(
#         y=chunk, sr=SAMPLE_RATE,
#         hop_length=HOP_LENGTH,
#     )
#     parts.append(oenv_chunk)

# oenv = np.concatenate(parts)

# # -------------------------------------------------
# # Tempogram + tempo estimate (same as DrumScript)
# # -------------------------------------------------
# tempogram = librosa.feature.tempogram(
#     onset_envelope=oenv,
#     sr=SAMPLE_RATE,
#     hop_length=HOP_LENGTH,
# )
# tempo_spectrum = np.sum(tempogram, axis=1)
# # Previous version used librosa defaults (sr=22050, hop=512),
# # which mislabelled BPM because the tempogram above uses
# # SAMPLE_RATE and HOP_LENGTH.
# # tempo_freqs = librosa.tempo_frequencies(
# #     tempogram.shape[0]
# # )
# tempo_freqs = librosa.tempo_frequencies(
#     tempogram.shape[0],
#     sr=SAMPLE_RATE,
#     hop_length=HOP_LENGTH,
# )

# mask = (tempo_freqs >= 60) & (tempo_freqs <= 240)
# plausible = tempo_spectrum[mask]
# if plausible.size == 0:
#     bpm = 120.0
# else:
#     idx = np.argmax(plausible)
#     bpm = float(tempo_freqs[mask][idx])

# -------------------------------------------------
# Tempo: call DrumScript's own estimate_tempo() on
# the FULL song, exactly as the CLI does. The
# chunked code above is commented out; the WASM
# overflow it worked around is now handled by the
# librosa.util.frame patch in initPyodide().
# -------------------------------------------------
from drumscript.audio_processor.tempo_detector import estimate_tempo
bpm = float(estimate_tempo(y, SAMPLE_RATE))


float(bpm)
  `);

  return { bpm: pyResult };
}

// ------------------------------------------------------------------
// 3. Transcription (drum stem input only -- no Demucs)
// ------------------------------------------------------------------

async function runTranscribe(
  audioArray,
  sr,
  timeSig
) {
  // We replicate the body of drumscript.transcribe() but skip
  // the stem-separation branch (full_song=False path).
  // This avoids calling extract_drum_stem() which shells out
  // to the demucs CLI.
  //
  // Output files are written to Pyodide's in-memory filesystem
  // at /tmp/ and then read back as bytes to send to the main
  // thread for download.

  await pyodide.runPythonAsync(`
import numpy as np
import json
import librosa
from drumscript.audio_processor.audio_loader import normalise_audio
from drumscript.audio_processor.onset_detector import detect_onsets
from drumscript.drum_classifier.classify import (
    classify_events,
)
from drumscript.notation_generator.score_builder import build_score
from drumscript.notation_generator.constants import (
    SAMPLE_RATE, HOP_LENGTH,
)

import os
os.makedirs("/tmp/ds_output", exist_ok=True)

audio_js = globals().get("_audio_data")
time_sig = globals().get("_time_sig")

# 6/8 is disabled until DrumScript's PDF beaming for compound
# time is fixed. Only allow supported values; anything else
# (including 6/8 or a missing value) falls back to 4/4.
SUPPORTED_TIME_SIGS = ("4/4", "3/4")
if time_sig not in SUPPORTED_TIME_SIGS:
    print(f"[ds-worker] Unsupported time signature {time_sig!r}; using 4/4")
    time_sig = "4/4"

y = np.asarray(audio_js.to_py(), dtype=np.float32)
y = normalise_audio(y)

# # -------------------------------------------------
# # WASM-safe chunked tempo estimation
# # (same approach as runTempo)
# # -------------------------------------------------
# chunk_sec = 5
# num_chunks = 6
# chunk_samples = chunk_sec * SAMPLE_RATE
# total_samples = len(y)
# total_sec = total_samples / SAMPLE_RATE

# if total_sec <= 120:
#     positions = list(range(
#         0, total_samples - chunk_samples,
#         chunk_samples
#     ))
#     if not positions:
#         positions = [0]
# else:
#     margin = int(2 * SAMPLE_RATE)
#     usable_start = margin
#     usable_end = total_samples - chunk_samples - margin
#     if usable_end <= usable_start:
#         usable_start = 0
#         usable_end = max(0, total_samples - chunk_samples)
#     step = max(
#         1,
#         (usable_end - usable_start) // num_chunks
#     )
#     positions = list(range(
#         usable_start, usable_end + 1, step
#     ))[:num_chunks]

# oenv_parts = []
# for pos in positions:
#     end = min(pos + chunk_samples, total_samples)
#     chunk = y[pos:end]
#     if len(chunk) < SAMPLE_RATE:
#         continue
#     oenv_chunk = librosa.onset.onset_strength(
#         y=chunk, sr=SAMPLE_RATE,
#         hop_length=HOP_LENGTH,
#     )
#     oenv_parts.append(oenv_chunk)

# oenv = np.concatenate(oenv_parts)

# tempogram = librosa.feature.tempogram(
#     onset_envelope=oenv,
#     sr=SAMPLE_RATE,
#     hop_length=HOP_LENGTH,
# )
# tempo_spectrum = np.sum(tempogram, axis=1)
# # Previous version used librosa defaults (sr=22050, hop=512),
# # which mislabelled BPM because the tempogram above uses
# # SAMPLE_RATE and HOP_LENGTH.
# # tempo_freqs = librosa.tempo_frequencies(
# #     tempogram.shape[0]
# # )
# tempo_freqs = librosa.tempo_frequencies(
#     tempogram.shape[0],
#     sr=SAMPLE_RATE,
#     hop_length=HOP_LENGTH,
# )
# mask = (tempo_freqs >= 60) & (tempo_freqs <= 240)
# plausible = tempo_spectrum[mask]
# if plausible.size == 0:
#     tempo = 120.0
# else:
#     idx = np.argmax(plausible)
#     tempo = float(tempo_freqs[mask][idx])

# # -------------------------------------------------
# # WASM-safe chunked onset detection
# # -------------------------------------------------
# # detect_onsets internally calls librosa STFT
# # which overflows on large arrays. Process in
# # chunks and merge, adjusting onset times.
# # Previous version: plain 5 s chunks. Created ghost onsets
# # at chunk joins and skipped a final chunk shorter than 1 s.
# # onset_chunk_sec = 5
# # onset_chunk_samples = onset_chunk_sec * SAMPLE_RATE
# # all_onsets = []
# # ostart = 0
# # while ostart < len(y):
# #     oend = min(ostart + onset_chunk_samples, len(y))
# #     ochunk = y[ostart:oend]
# #     if len(ochunk) < SAMPLE_RATE:
# #         break
# #     chunk_onsets = detect_onsets(ochunk, SAMPLE_RATE)
# #     # Offset onsets by chunk start position
# #     offset_sec = ostart / SAMPLE_RATE
# #     for onset in chunk_onsets:
# #         all_onsets.append(onset + offset_sec)
# #     ostart += onset_chunk_samples
# #
# # onsets = np.array(all_onsets)

# # Padded chunks: each 3 s core is processed with 1 s of
# # context either side (5 s window, same WASM size as before).
# # Only onsets inside the core are kept, so chunk joins no
# # longer create ghost onsets and the final short core is
# # still processed. Matches full-array detect_onsets on test.wav.
# onset_core_sec = 3
# onset_pad_sec = 1
# onset_core_samples = int(onset_core_sec * SAMPLE_RATE)
# onset_pad_samples = int(onset_pad_sec * SAMPLE_RATE)
# all_onsets = []
# core_start = 0
# while core_start < len(y):
#     core_end = min(core_start + onset_core_samples, len(y))
#     win_start = max(0, core_start - onset_pad_samples)
#     win_end = min(len(y), core_end + onset_pad_samples)
#     window_onsets = detect_onsets(y[win_start:win_end], SAMPLE_RATE)
#     win_offset_sec = win_start / SAMPLE_RATE
#     core_start_sec = core_start / SAMPLE_RATE
#     core_end_sec = core_end / SAMPLE_RATE
#     for onset in window_onsets:
#         onset_abs = onset + win_offset_sec
#         if core_start_sec <= onset_abs < core_end_sec:
#             all_onsets.append(onset_abs)
#     core_start += onset_core_samples

# onsets = np.array(all_onsets)

# -------------------------------------------------
# Tempo + onsets: call DrumScript exactly as
# drumscript.transcribe() does, on the FULL song.
# -------------------------------------------------
# The chunked tempo and padded chunked onset code
# above is commented out. It made the web output
# differ from the DrumScript CLI (onsets shifted by
# up to 8 ms, a different tempo and quantisation
# grid). The WASM overflow it worked around is now
# handled by the librosa.util.frame patch in
# initPyodide(), so the full array can be used.
from drumscript.audio_processor.tempo_detector import estimate_tempo
tempo = float(estimate_tempo(y, SAMPLE_RATE))
onsets = detect_onsets(y, SAMPLE_RATE)


# -------------------------------------------------
# Classify + build score
# -------------------------------------------------
events_raw = classify_events(y, SAMPLE_RATE, onsets)
detected_events = [
    {
        "time_sec": ev["time_sec"],
        "instruments": ev["instruments"],
        "debug_features": ev["debug_features"],
    }
    for ev in events_raw
]

output_path = "/tmp/ds_output/transcription.pdf"
build_score(
    detected_events=detected_events,
    tempo=tempo,
    output_path=output_path,
    time_signature=time_sig,
)

# Read files back as bytes for transfer to main thread
result_files = {}
for ext in ["pdf", "json", "mid"]:
    fpath = f"/tmp/ds_output/transcription.{ext}"
    if os.path.exists(fpath):
        with open(fpath, "rb") as f:
            result_files[ext] = f.read()

_ds_tempo = float(tempo)
_ds_num_onsets = len(onsets)
_ds_num_events = len(detected_events)
_ds_files = result_files
  `);

  // Extract results from Python globals
  const tempo = pyodide.globals.get("_ds_tempo");
  const numOnsets = pyodide.globals.get("_ds_num_onsets");
  const numEvents = pyodide.globals.get("_ds_num_events");
  const filesProxy = pyodide.globals.get("_ds_files");

  // Convert file bytes to transferable ArrayBuffers
  const files = {};
  const pyFiles = filesProxy.toJs();
  for (const [ext, pyBytes] of pyFiles.entries()) {
    // pyBytes is a Uint8Array after toJs()
    files[ext] = new Uint8Array(pyBytes).buffer;
  }
  filesProxy.destroy();

  return {
    tempo: tempo,
    numOnsets: numOnsets,
    numEvents: numEvents,
    files: files,
  };
}

// ------------------------------------------------------------------
// 4. Message handler
// ------------------------------------------------------------------

self.onmessage = async function (e) {
  const { id, action, payload } = e.data;

  try {
    if (action === "init") {
      await initPyodide();
      return;
    }

    if (!pyodide) {
      throw new Error(
        "Pyodide not initialised. Send {action:'init'} first."
      );
    }

    // Inject audio data into the Python global scope so the
    // Python code above can access it via globals().get().
    if (payload && payload.audioData) {
      pyodide.globals.set(
        "_audio_data",
        payload.audioData
      );
    }
    if (payload && payload.timeSig) {
      pyodide.globals.set("_time_sig", payload.timeSig);
    }

    let result;

    if (action === "tempo") {
      sendStatus("Detecting tempo...");
      result = await runTempo(
        payload.audioData,
        payload.sr
      );
    } else if (action === "transcribe") {
      sendStatus("Transcribing...");
      result = await runTranscribe(
        payload.audioData,
        payload.sr,
        payload.timeSig
      );
    } else {
      throw new Error("Unknown action: " + action);
    }

    sendStatus("Done");
    // Previous version:
    // self.postMessage({ id, action, result });
    const transfer = result && result.files ? Object.values(result.files) : [];
    self.postMessage({ id, action, result }, transfer);
  } catch (err) {
    self.postMessage({
      id,
      error: err.message || String(err),
    });
  } finally {
    if (action === "tempo" || action === "transcribe") {
      cleanupAfterRun();
    }
  }
};

// ------------------------------------------------------------------
// 5. Memory clean-up after each run
// ------------------------------------------------------------------
const RUN_GLOBALS = [
  "_audio_data", "_time_sig", "audio_js", "time_sig", "y",
  "bpm", "tempo", "onsets", "events_raw", "detected_events",
  "output_path", "result_files", "ext", "fpath", "f",
  "_ds_tempo", "_ds_num_onsets", "_ds_num_events", "_ds_files",
];

function cleanupAfterRun() {
  if (!pyodide) return;
  try {
    pyodide.runPython(`
import gc
import os

for _ds_name in ${JSON.stringify(RUN_GLOBALS)}:
    globals().pop(_ds_name, None)

_ds_output_dir = "/tmp/ds_output"
if os.path.isdir(_ds_output_dir):
    for _ds_file in os.listdir(_ds_output_dir):
        os.remove(os.path.join(_ds_output_dir, _ds_file))

for _ds_name in ("_ds_output_dir", "_ds_file"):
    globals().pop(_ds_name, None)
del _ds_name

gc.collect()
    `);
    console.log("[ds-worker] memory cleaned up after run");
  } catch (err) {
    console.warn("[ds-worker] memory clean-up failed", err);
  }
}

// ------------------------------------------------------------------
// 6. Helpers
// ------------------------------------------------------------------

function sendStatus(message) {
  self.postMessage({ type: "status", message });
}
