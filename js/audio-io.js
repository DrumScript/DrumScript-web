// js/audio-io.js
// ---------------------------------------------------------------
// Handles browser-side audio decoding (Web Audio API) and
// encoding (WAV).  Also provides a download helper.
// ---------------------------------------------------------------

"use strict";

/**
 * Decode an uploaded File (WAV or MP3) into a mono Float32Array.
 *
 * Uses the Web Audio API's decodeAudioData, which handles all
 * common formats the browser supports.  The result is always
 * resampled to `targetSr` (default 44100 Hz, matching
 * DrumScript's SAMPLE_RATE constant, which the worker uses for
 * all timing and frequency maths).
 *
 * @param {File}   file       The File object from an <input> or drop.
 * @param {number} [targetSr] Target sample rate.  Default 44100.
 * @returns {Promise<{samples: Float32Array, sr: number}>}
 */
// async function decodeAudioFile(file, targetSr = 22050) {
async function decodeAudioFile(file, targetSr = 44100) {
  // OfflineAudioContext lets us decode at an exact sample rate
  // without needing speakers or playback.
  const arrayBuf = await file.arrayBuffer();

  // First decode at the file's native rate so we know its duration.
  const tmpCtx = new (
    window.AudioContext || window.webkitAudioContext
  )();
  const decoded = await tmpCtx.decodeAudioData(arrayBuf);
  tmpCtx.close();

  // Now re-decode at the target rate using OfflineAudioContext.
  const numSamples = Math.ceil(
    decoded.duration * targetSr
  );
  const offCtx = new OfflineAudioContext(
    1,            // mono
    numSamples,
    targetSr
  );
  // We need a fresh copy of the ArrayBuffer because
  // decodeAudioData detaches it.
  const arrayBuf2 = await file.arrayBuffer();
  const buf = await offCtx.decodeAudioData(arrayBuf2);
  const src = offCtx.createBufferSource();
  src.buffer = buf;
  src.connect(offCtx.destination);
  src.start();
  const rendered = await offCtx.startRendering();

  return {
    samples: rendered.getChannelData(0),
    sr: targetSr,
  };
}

/**
 * Encode a Float32Array as a 16-bit PCM WAV Blob.
 *
 * Useful for letting users download processed audio from Pyodide.
 *
 * @param {Float32Array} samples  Mono audio data in [-1, 1].
 * @param {number}       sr       Sample rate.
 * @returns {Blob}
 */
function encodeWav(samples, sr) {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  // RIFF header
  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeString(view, 8, "WAVE");

  // fmt chunk
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true);       // chunk size
  view.setUint16(20, 1, true);        // PCM
  view.setUint16(22, 1, true);        // mono
  view.setUint32(24, sr, true);       // sample rate
  view.setUint32(28, sr * 2, true);   // byte rate
  view.setUint16(32, 2, true);        // block align
  view.setUint16(34, 16, true);       // bits per sample

  // data chunk
  writeString(view, 36, "data");
  view.setUint32(40, numSamples * 2, true);

  // Convert float -> int16
  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

/** Write an ASCII string into a DataView at the given offset. */
function writeString(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/**
 * Trigger a browser download of a Blob with the given filename.
 *
 * @param {Blob}   blob     The data to download.
 * @param {string} filename Suggested file name.
 */
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  // Clean up after a short delay so the download starts
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 100);
}
