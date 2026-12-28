/* ============================================================
   DrumScript-web -- separate.js
   Step 1 test page: drum separation in the browser with
   Demucs v4 (htdemucs) via demucs-web + ONNX Runtime Web.

   Outputs:
     - drum stem or bass stem (stereo WAV or MP3)
     - backing track = the other three stems mixed (stereo WAV or MP3)

   The model runs in js/separate-worker.js so the page stays
   responsive. Decoding and WAV encoding happen here because
   OfflineAudioContext is not available inside workers.

   Standalone: does not touch the main app or the Pyodide worker.
   ============================================================ */

const SAMPLE_RATE = 44100;   // Demucs and DrumScript both use 44100 Hz
const MODEL_CACHE_NAME = "drumscript-models-v1";
const MODEL_SIZE_MB = 180;
const WARN_MINUTES = 10;
const MAX_MINUTES = 20;
const MAX_FILE_MB = 500;
const LOW_MEMORY_GB = 4;
const MEMORY_NOTE = "Separation can use up to 5 GB of memory. If your computer runs short of memory, it uses swap "
  + "(space on its disk) instead, which slows it down. Close other apps and browser tabs first. The memory is freed "
  + "when the run ends, when you press Cancel, or when you leave the page.";

// ------------------------------------------------------------------
// DOM
// ------------------------------------------------------------------
const statusBanner = document.getElementById("status-banner");
const uploadCard = document.getElementById("upload-card");
const fileInput = document.getElementById("file-input");
const fileNameEl = document.getElementById("file-name");
const btnSeparate = document.getElementById("btn-separate");
const progressWrap = document.getElementById("progress-wrap");
const progressBar = document.getElementById("progress-bar");
const outputPanel = document.getElementById("output-panel");
const outputContent = document.getElementById("output-content");
const btnCancel = document.getElementById("btn-cancel");
const preflightEl = document.getElementById("preflight");
const preflightList = document.getElementById("preflight-list");
const btnPreflightContinue = document.getElementById("btn-preflight-continue");
const btnPreflightBack = document.getElementById("btn-preflight-back");
const modelStoreStatus = document.getElementById("model-store-status");
const btnRemoveModel = document.getElementById("btn-remove-model");
const feedbackEl = document.getElementById("feedback");
const btnThumbUp = document.getElementById("btn-thumb-up");
const btnThumbDown = document.getElementById("btn-thumb-down");
const feedbackThanks = document.getElementById("feedback-thanks");
const feedbackText = document.getElementById("feedback-text");
const btnFeedbackGithub = document.getElementById("btn-feedback-github");
const btnFeedbackEmail = document.getElementById("btn-feedback-email");
const FEEDBACK_EMAIL = "hello.drumscript@gmail.com";
const WEB_ISSUE_URL = "https://github.com/DrumScript/DrumScript-web/issues/new";
let lastRun = null;
let feedbackRating = null;

let selectedFile = null;
let workerReady = false;
let busy = false;
let pending = null;          // { resolve, reject } for the current run
let cancelled = false;
let modelStored = false;
let featuresOk = false;
let memoryNoticeAccepted = false;
let readyWaiters = [];
const objectUrls = [];       // revoked on each new run

function setStatus(message, kind = "") {
  statusBanner.textContent = message;
  statusBanner.className = kind;
  console.log(`[separate] ${message}`);
}

function setProgress(fraction) {
  progressWrap.classList.add("visible");
  progressBar.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)} s`;
}

function updateButton() {
  // btnSeparate.disabled = !(selectedFile && workerReady && !busy);
  btnSeparate.disabled = !(selectedFile && featuresOk && !busy);
  btnCancel.hidden = !busy;
  btnRemoveModel.disabled = busy || !modelStored;
}

// ------------------------------------------------------------------
// Worker
// ------------------------------------------------------------------
// const worker = new Worker("js/separate-worker.js", { type: "module" });

// worker.onmessage = (e) => {
//   const msg = e.data;
//   if (msg.type === "ready") {
//     workerReady = true;
//     updateButton();
//     setStatus(selectedFile ? "Ready to separate" : "Choose a WAV or MP3 file");
//   } else if (msg.type === "status") {
//     setStatus(msg.message);
//   } else if (msg.type === "progress") {
//     setProgress(msg.fraction);
//   } else if (msg.type === "result" && pending) {
//     pending.resolve(msg);
//     pending = null;
//   } else if (msg.type === "error" && pending) {
//     pending.reject(new Error(msg.message));
//     pending = null;
//   }
// };

// worker.onerror = (e) => {
//   console.error("[separate] worker error", e);
//   setStatus(`Error: separation worker failed to load (${e.message || "see console"})`, "error");
//   if (pending) {
//     pending.reject(new Error(e.message || "worker error"));
//     pending = null;
//   }
// };

// Previous version (above, commented out) kept one worker for the whole
// page session, so the model and its memory stayed loaded after a run.
// Now a fresh worker is created at page load and after every run, and
// the used one is terminated. Terminating a worker frees everything it
// held (model session, WebGPU buffers, WASM memory). The model reloads
// from the browser cache on the next run, which takes about a second.
let worker = null;
let hasRun = false;

function handleWorkerMessage(e) {
  const msg = e.data;
  if (msg.type === "ready") {
    workerReady = true;
    updateButton();
    // if (!hasRun) {
    //   setStatus(selectedFile ? "Ready to separate" : "Choose a WAV or MP3 file");
    // }
    for (const waiter of readyWaiters.splice(0)) waiter.resolve();
  } else if (msg.type === "status") {
    setStatus(msg.message);
  } else if (msg.type === "progress") {
    setProgress(msg.fraction);
  } else if (msg.type === "result" && pending) {
    pending.resolve(msg);
    pending = null;
  } else if (msg.type === "error" && pending) {
    pending.reject(new Error(msg.message));
    pending = null;
  }
}

function handleWorkerError(e) {
  console.error("[separate] worker error", e);
  setStatus(`Error: separation worker failed to load (${e.message || "see console"})`, "error");
  if (pending) {
    pending.reject(new Error(e.message || "worker error"));
    pending = null;
  }
  for (const waiter of readyWaiters.splice(0)) waiter.reject(new Error(e.message || "worker error"));
}

function createWorker() {
  workerReady = false;
  updateButton();
  worker = new Worker("js/separate-worker.js", { type: "module" });
  worker.onmessage = handleWorkerMessage;
  worker.onerror = handleWorkerError;
}

// Terminates the current worker (freeing its memory) and starts a fresh
// one for the next run. Only affects this page's own worker.
function recycleWorker() {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  workerReady = false;
  // createWorker();
}

function ensureWorker() {
  if (worker && workerReady) return Promise.resolve();
  if (!worker) createWorker();
  return new Promise((resolve, reject) => readyWaiters.push({ resolve, reject }));
}

// Previous version:
// createWorker();
(async function boot() {
  if (typeof detectCapabilities === "function") {
    const warning = capabilityWarning(await detectCapabilities());
    if (warning) {
      setStatus(warning, "error");
      return;
    }
  }
  featuresOk = true;
  updateButton();
  // createWorker();
})();

function getTarget() {
  const checked = document.querySelector('input[name="target"]:checked');
  return checked && checked.value === "bass" ? "bass" : "drums";
}

// ------------------------------------------------------------------
// Stored model: check and remove
// ------------------------------------------------------------------
async function refreshModelStore() {
  try {
    if (!("caches" in self)) throw new Error("Cache API unavailable");
    const has = await caches.has(MODEL_CACHE_NAME);
    const keys = has ? await (await caches.open(MODEL_CACHE_NAME)).keys() : [];
    modelStored = keys.length > 0;
    modelStoreStatus.textContent = modelStored
      ? `Demucs model stored in this browser (about ${MODEL_SIZE_MB} MB).`
      : "No model stored in this browser.";
  } catch (err) {
    modelStored = false;
    modelStoreStatus.textContent = "This browser does not allow the model to be stored.";
  }
  updateButton();
}

btnRemoveModel.addEventListener("click", async () => {
  if (busy) return;
  try {
    await caches.delete(MODEL_CACHE_NAME);
    countEvent("model-removed", "Downloaded model removed");
  } catch (err) {
    console.warn("[separate] could not remove model", err);
  }
  await refreshModelStore();
  if (!modelStored) modelStoreStatus.textContent = "Model removed. It will be downloaded again if you run a separation.";
});

// ------------------------------------------------------------------
// Checks before a run
// ------------------------------------------------------------------
function probeDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    const done = (value) => {
      clearTimeout(timer);
      audio.removeAttribute("src");
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 10000);
    audio.preload = "metadata";
    audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

function isPhoneOrTablet() {
  const ua = navigator.userAgent || "";
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
    || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

async function storageFreeMb() {
  try {
    if (!navigator.storage || !navigator.storage.estimate) return null;
    const { quota, usage } = await navigator.storage.estimate();
    if (!quota) return null;
    return (quota - (usage || 0)) / 1e6;
  } catch (err) {
    return null;
  }
}

function askToContinue(messages) {
  return new Promise((resolve) => {
    preflightList.innerHTML = messages.map((m) => `<li>${m}</li>`).join("");
    preflightEl.hidden = false;
    btnSeparate.hidden = true;
    const finish = (answer) => {
      preflightEl.hidden = true;
      btnSeparate.hidden = false;
      btnPreflightContinue.onclick = null;
      btnPreflightBack.onclick = null;
      resolve(answer);
    };
    btnPreflightContinue.onclick = () => finish(true);
    btnPreflightBack.onclick = () => finish(false);
    btnPreflightContinue.focus();
  });
}

async function preflight(file) {
  const sizeMb = file.size / 1e6;
  if (sizeMb > MAX_FILE_MB) {
    setStatus(`This file is ${sizeMb.toFixed(0)} MB. Files larger than ${MAX_FILE_MB} MB are not accepted.`, "error");
    return false;
  }

  setStatus("Checking the file...");
  const durationSec = await probeDuration(file);
  if (durationSec !== null && durationSec > MAX_MINUTES * 60) {
    setStatus(`This song is ${(durationSec / 60).toFixed(1)} minutes long. Songs longer than ${MAX_MINUTES} minutes are not accepted, `
      + "because they need more memory than most computers can give a browser tab. Cut it into shorter sections and try again.", "error");
    return false;
  }

  const warnings = [];
  if (!memoryNoticeAccepted) warnings.push(MEMORY_NOTE);
  if (durationSec !== null && durationSec > WARN_MINUTES * 60) {
    warnings.push(`This song is ${(durationSec / 60).toFixed(1)} minutes long. Separation may take ${Math.ceil(durationSec / 60)} minutes `
      + "or more and will use a lot of memory.");
  }
  if (navigator.deviceMemory && navigator.deviceMemory <= LOW_MEMORY_GB) {
    warnings.push(`Your browser reports ${navigator.deviceMemory} GB of memory or less. Separation may fail or slow your computer down. `
      + "Close other apps and tabs first.");
  }
  if (isPhoneOrTablet()) {
    warnings.push("This looks like a phone or tablet. Separation needs more memory than most phones allow a web page, "
      + "may fail, and will use battery quickly.");
  }
  if (!modelStored) {
    const freeMb = await storageFreeMb();
    let line = `The Demucs model (about ${MODEL_SIZE_MB} MB) will be downloaded from Hugging Face and stored in this browser. `
      + "On a mobile data connection this uses data.";
    if (freeMb !== null && freeMb < MODEL_SIZE_MB * 1.5) {
      line += " There may not be enough browser storage to keep it, so it may be downloaded again next time.";
    }
    warnings.push(line);
  }

  if (warnings.length === 0) return true;
  setStatus("Please read the notes below before starting.");
  const answer = await askToContinue(warnings);
  if (!answer) setStatus("Not started.");
  if (answer) memoryNoticeAccepted = true;
  return answer;
}

// function runSeparation(left, right) {
//   return new Promise((resolve, reject) => {
//     pending = { resolve, reject };
//     worker.postMessage({ action: "separate", left, right }, [left.buffer, right.buffer]);
//   });
// }
// function runSeparation(left, right, format) {
//   return new Promise((resolve, reject) => {
//     pending = { resolve, reject };
//     worker.postMessage({ action: "separate", left, right, format }, [left.buffer, right.buffer]);
//   });
// }
function runSeparation(left, right, format, target) {
  return new Promise((resolve, reject) => {
    pending = { resolve, reject };
    worker.postMessage({ action: "separate", left, right, format, target }, [left.buffer, right.buffer]);
  });
}

// ------------------------------------------------------------------
// Output format (WAV or MP3)
// ------------------------------------------------------------------
function getOutputFormat() {
  const checked = document.querySelector('input[name="out-format"]:checked');
  return checked && checked.value === "mp3" ? "mp3" : "wav";
}

// Default the output format to match the input file's format.
function setOutputFormatFromFile(file) {
  const isMp3 = /\.mp3$/i.test(file.name) || file.type === "audio/mpeg";
  const target = document.querySelector(`input[name="out-format"][value="${isMp3 ? "mp3" : "wav"}"]`);
  if (target) target.checked = true;
}

// ------------------------------------------------------------------
// File selection (click or drag and drop)
// ------------------------------------------------------------------
function chooseFile(file) {
  if (!file) return;
  selectedFile = file;
  hideFeedback();
  fileNameEl.textContent = file.name;
  setOutputFormatFromFile(file);
  updateButton();
  // setStatus(workerReady ? "Ready to separate" : "Loading separation engine...");
  setStatus("Ready to separate");
}

fileInput.addEventListener("change", () => chooseFile(fileInput.files[0]));
uploadCard.addEventListener("dragover", (e) => {
  e.preventDefault();
  uploadCard.classList.add("dragover");
});
uploadCard.addEventListener("dragleave", () => uploadCard.classList.remove("dragover"));
uploadCard.addEventListener("drop", (e) => {
  e.preventDefault();
  uploadCard.classList.remove("dragover");
  chooseFile(e.dataTransfer.files[0]);
});

// ------------------------------------------------------------------
// Audio: decode to stereo at 44100 Hz
// ------------------------------------------------------------------
async function decodeStereo(file) {
  const encoded = await file.arrayBuffer();
  // decodeAudioData resamples to the context's rate (44100 Hz).
  const decodeCtx = new OfflineAudioContext(2, 1, SAMPLE_RATE);
  const decoded = await decodeCtx.decodeAudioData(encoded);

  // Render through a 2-channel context so mono files become stereo
  // (mono is copied to both channels) and anything else is downmixed.
  const length = decoded.length;
  const renderCtx = new OfflineAudioContext(2, length, SAMPLE_RATE);
  const source = renderCtx.createBufferSource();
  source.buffer = decoded;
  source.connect(renderCtx.destination);
  source.start();
  const rendered = await renderCtx.startRendering();

  // Copy out so the buffers can be transferred to the worker.
  return {
    left: new Float32Array(rendered.getChannelData(0)),
    right: new Float32Array(rendered.getChannelData(1)),
    durationSec: length / SAMPLE_RATE,
  };
}

// The page-side WAV encoder, peak check and results view below are
// replaced by encoding in js/separate-worker.js (WAV or MP3, with a
// shared gain so nothing clips) and showResults() further down.
// // ------------------------------------------------------------------
// // Audio: WAV encoding
// // ------------------------------------------------------------------
// // 16-bit PCM stereo WAV. Samples outside [-1, 1] are clipped.
// function encodeWav(left, right, sampleRate) {
//   const numFrames = left.length;
//   const bytesPerSample = 2;
//   const blockAlign = 2 * bytesPerSample;
//   const dataSize = numFrames * blockAlign;
//   const buffer = new ArrayBuffer(44 + dataSize);
//   const view = new DataView(buffer);

//   const writeString = (pos, text) => {
//     for (let i = 0; i < text.length; i++) view.setUint8(pos + i, text.charCodeAt(i));
//   };
//   writeString(0, "RIFF");
//   view.setUint32(4, 36 + dataSize, true);
//   writeString(8, "WAVE");
//   writeString(12, "fmt ");
//   view.setUint32(16, 16, true);              // fmt chunk size
//   view.setUint16(20, 1, true);               // PCM
//   view.setUint16(22, 2, true);               // channels
//   view.setUint32(24, sampleRate, true);
//   view.setUint32(28, sampleRate * blockAlign, true);
//   view.setUint16(32, blockAlign, true);
//   view.setUint16(34, 8 * bytesPerSample, true);
//   writeString(36, "data");
//   view.setUint32(40, dataSize, true);

//   let pos = 44;
//   for (let i = 0; i < numFrames; i++) {
//     for (const channel of [left, right]) {
//       const s = Math.max(-1, Math.min(1, channel[i]));
//       view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
//       pos += 2;
//     }
//   }
//   return new Blob([buffer], { type: "audio/wav" });
// }

// function peak(left, right) {
//   let p = 0;
//   for (let i = 0; i < left.length; i++) {
//     p = Math.max(p, Math.abs(left[i]), Math.abs(right[i]));
//   }
//   return p;
// }

// // ------------------------------------------------------------------
// // Results
// // ------------------------------------------------------------------
// function showResults(baseName, drums, backing, timings) {
//   for (const url of objectUrls.splice(0)) URL.revokeObjectURL(url);

//   const items = [
//     { label: "Drum stem", file: `${baseName}_drums.wav`, audio: drums },
//     { label: "Backing track (no drums)", file: `${baseName}_no_drums.wav`, audio: backing },
//   ];

//   let html = "";
//   for (const item of items) {
//     const blob = encodeWav(item.audio.left, item.audio.right, SAMPLE_RATE);
//     const url = URL.createObjectURL(blob);
//     objectUrls.push(url);
//     const clipped = peak(item.audio.left, item.audio.right) > 1 ? " (peaks clipped)" : "";
//     html += `
//       <div class="result-row"><span>${item.label}${clipped}</span>
//         <a href="${url}" download="${item.file}">Download</a></div>
//       <audio controls src="${url}" style="width:100%;margin:0.4rem 0 0.8rem"></audio>`;
//   }

//   html += `
//     <div class="result-row"><span>Backend</span><span>${timings.backend}</span></div>
//     <div class="result-row"><span>Cross-origin isolated</span><span>${timings.crossOriginIsolated ? "yes" : "no"}</span></div>
//     <div class="result-row"><span>Track length</span><span>${seconds(timings.durationMs)}</span></div>
//     <div class="result-row"><span>Model</span>
//       <span>${timings.modelMs ? `${timings.fromCache ? "from cache" : "downloaded"} in ${seconds(timings.modelMs)}`
//         : "already loaded"}</span></div>
//     <div class="result-row"><span>Decode</span><span>${seconds(timings.decodeMs)}</span></div>
//     <div class="result-row"><span>Separation</span><span>${seconds(timings.separateMs)}
//       (${(timings.separateMs / timings.durationMs).toFixed(2)}x track length)</span></div>`;

//   outputContent.innerHTML = html;
//   outputPanel.classList.add("visible");
// }

// ------------------------------------------------------------------
// Results (files encoded by the worker)
// ------------------------------------------------------------------
function countEvent(name, title) {
  if (window.goatcounter && typeof window.goatcounter.count === "function") {
    window.goatcounter.count({ path: name, title: title || name, event: true });
  }
}

outputContent.addEventListener("click", (e) => {
  const link = e.target.closest("a[download]");
  if (!link) return;
  const file = link.getAttribute("download") || "";
  const ext = file.split(".").pop().toLowerCase();
  // const part = file.includes("_no_drums.") ? "backing" : "drums";
  let part = "drums";
  if (file.includes("_no_drums.")) part = "backing-no-drums";
  else if (file.includes("_no_bass.")) part = "backing-no-bass";
  else if (file.includes("_bass.")) part = "bass";
  countEvent(`download-${part}-${ext}`, `Download ${part.replace(/-/g, " ")} ${ext.toUpperCase()}`);
});

// ------------------------------------------------------------------
// Feedback on a result
// ------------------------------------------------------------------
function showFeedback(run) {
  lastRun = run;
  feedbackRating = null;
  btnThumbUp.disabled = false;
  btnThumbDown.disabled = false;
  btnThumbUp.setAttribute("aria-pressed", "false");
  btnThumbDown.setAttribute("aria-pressed", "false");
  feedbackThanks.textContent = "";
  updateFeedbackButtons();
  feedbackEl.hidden = false;
}

function hideFeedback() {
  feedbackEl.hidden = true;
  lastRun = null;
}

function rateResult(rating) {
  if (feedbackRating || !lastRun) return;
  feedbackRating = rating;
  btnThumbUp.setAttribute("aria-pressed", String(rating === "useful"));
  btnThumbDown.setAttribute("aria-pressed", String(rating === "not-useful"));
  btnThumbUp.disabled = true;
  btnThumbDown.disabled = true;
  countEvent(`feedback-separation-${rating}`, `Separation rated ${rating.replace("-", " ")} (${lastRun.target})`);
  feedbackThanks.textContent = "Thank you. Your rating was counted anonymously.";
  updateFeedbackButtons();
}

function updateFeedbackButtons() {
  const hasContent = feedbackText.value.trim().length > 0 || feedbackRating !== null;
  btnFeedbackGithub.disabled = !hasContent;
  btnFeedbackEmail.disabled = !hasContent;
}

function feedbackDetails() {
  const versionEl = document.getElementById("ds-version");
  const lines = [
    "Tool: DrumScript-web (Extract Drums or Bass)",
    `Part extracted: ${lastRun.target}`,
    `Output format: ${lastRun.format.toUpperCase()}`,
    `Backend: ${lastRun.backend}`,
    `DrumScript version shown on the page: ${(versionEl && versionEl.textContent) || "unknown"}`,
  ];
  if (feedbackRating) lines.push(`Rating: ${feedbackRating.replace("-", " ")}`);
  lines.push(`Browser: ${navigator.userAgent}`);
  return lines;
}

function githubFeedbackUrl() {
  const comment = feedbackText.value.trim();
  const body = ["## Feedback", "", comment || "(no comment)", "", "## Details", ""]
    .concat(feedbackDetails().map((l) => `- ${l}`)).join("\n");
  const params = new URLSearchParams();
  params.set("title", `[FEEDBACK] Separation (${lastRun.target}): ${comment ? comment.slice(0, 60) : "rating"}`);
  params.set("body", body);
  return `${WEB_ISSUE_URL}?${params.toString()}`;
}

function emailFeedbackUrl() {
  const body = [feedbackText.value.trim() || "(no comment)", "", "---"].concat(feedbackDetails()).join("\n");
  return `mailto:${FEEDBACK_EMAIL}?subject=${encodeURIComponent(`DrumScript-web feedback: separation (${lastRun.target})`)}`
    + `&body=${encodeURIComponent(body)}`;
}

btnThumbUp.addEventListener("click", () => rateResult("useful"));
btnThumbDown.addEventListener("click", () => rateResult("not-useful"));
feedbackText.addEventListener("input", updateFeedbackButtons);
btnFeedbackGithub.addEventListener("click", () => {
  if (lastRun) window.open(githubFeedbackUrl(), "_blank", "noopener");
});
btnFeedbackEmail.addEventListener("click", () => {
  if (!lastRun) return;
  const link = document.createElement("a");
  link.href = emailFeedbackUrl();
  link.click();
});

function formatBytes(bytes) {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

function showResults(baseName, drumsBlob, backingBlob, timings) {
  for (const url of objectUrls.splice(0)) URL.revokeObjectURL(url);

  const ext = timings.format === "mp3" ? "mp3" : "wav";
  // const items = [
  //   { label: "Drum stem", file: `${baseName}_drums.${ext}`, blob: drumsBlob },
  //   { label: "Backing track (no drums)", file: `${baseName}_no_drums.${ext}`, blob: backingBlob },
  // ];
  const target = timings.target === "bass" ? "bass" : "drums";
  const items = [
    { label: target === "bass" ? "Bass stem" : "Drum stem", file: `${baseName}_${target}.${ext}`, blob: drumsBlob },
    { label: `Backing track (no ${target})`, file: `${baseName}_no_${target}.${ext}`, blob: backingBlob },
  ];

  let html = "";
  for (const item of items) {
    const url = URL.createObjectURL(item.blob);
    objectUrls.push(url);
    html += `
      <div class="result-row"><span>${item.label} (${ext.toUpperCase()}, ${formatBytes(item.blob.size)})</span>
        <a href="${url}" download="${item.file}">Download</a></div>
      <audio controls src="${url}" style="width:100%;margin:0.4rem 0 0.8rem"></audio>`;
  }

  const level = timings.gainDb < -0.005
    ? `turned down ${(-timings.gainDb).toFixed(1)} dB to avoid clipping`
    : "unchanged";

  html += `
    <div class="result-row"><span>Output level</span><span>${level}</span></div>
    <div class="result-row"><span>Backend</span><span>${timings.backend}</span></div>
    <div class="result-row"><span>Cross-origin isolated</span><span>${timings.crossOriginIsolated ? "yes" : "no"}</span></div>
    <div class="result-row"><span>Track length</span><span>${seconds(timings.durationMs)}</span></div>
    <div class="result-row"><span>Model</span>
      <span>${timings.modelMs ? `${timings.fromCache ? "from cache" : "downloaded"} in ${seconds(timings.modelMs)}`
        : "already loaded"}</span></div>
    <div class="result-row"><span>Decode</span><span>${seconds(timings.decodeMs)}</span></div>
    <div class="result-row"><span>Separation</span><span>${seconds(timings.separateMs)}
      (${(timings.separateMs / timings.durationMs).toFixed(2)}x track length)</span></div>
    <div class="result-row"><span>Encoding</span><span>${seconds(timings.encodeMs)}</span></div>`;

  outputContent.innerHTML = html;
  outputPanel.classList.add("visible");
}

// ------------------------------------------------------------------
// Main action
// ------------------------------------------------------------------
btnSeparate.addEventListener("click", async () => {
  // if (!selectedFile || !workerReady || busy) return;
  if (!selectedFile || !featuresOk || busy) return;
  busy = true;
  cancelled = false;
  hideFeedback();
  btnSeparate.disabled = true;
  btnRemoveModel.disabled = true;

  const accepted = await preflight(selectedFile);
  if (!accepted) {
    busy = false;
    updateButton();
    return;
  }
  updateButton();

  try {
    if (!workerReady) setStatus("Loading separation engine...");
    await ensureWorker();
    if (cancelled) throw new Error("Cancelled");
    setStatus("Decoding audio...");
    const t0 = performance.now();
    const audio = await decodeStereo(selectedFile);
    const decodeMs = performance.now() - t0;
    if (cancelled) throw new Error("Cancelled");

    setProgress(0);
    // const result = await runSeparation(audio.left, audio.right);
    // const result = await runSeparation(audio.left, audio.right, getOutputFormat());
    const target = getTarget();
    const result = await runSeparation(audio.left, audio.right, getOutputFormat(), target);
    hasRun = true;

    // Free the worker's memory now that the stems are back.
    recycleWorker();

    const timings = {
      ...result.info,
      decodeMs,
      durationMs: audio.durationSec * 1000,
    };
    const baseName = selectedFile.name.replace(/\.[^.]+$/, "");
    // showResults(baseName, result.drums, result.backing, timings);
    // showResults(baseName, result.drumsBlob, result.backingBlob, timings);
    showResults(baseName, result.stemBlob, result.backingBlob, timings);
    showFeedback({ target, backend: timings.backend, format: timings.format === "mp3" ? "mp3" : "wav" });
    setStatus("Done", "ready");
    // countEvent("separation-complete", `Separation complete (${timings.backend}, ${timings.format === "mp3" ? "mp3" : "wav"})`);
    countEvent("separation-complete", `Separation complete (${target}, ${timings.backend}, ${timings.format === "mp3" ? "mp3" : "wav"})`);
  } catch (err) {
    if (cancelled) {
      countEvent("separation-cancelled", "Separation cancelled");
      setStatus("Cancelled. The separation was stopped and its memory was freed.");
    } else {
      console.error("[separate]", err);
      countEvent("separation-error", "Separation error");
      setStatus(`Error: ${err.message || err}`, "error");
      // Also free the worker's memory after a failed run.
      hasRun = true;
      recycleWorker();
    }
  } finally {
    busy = false;
    progressWrap.classList.remove("visible");
    updateButton();
    refreshModelStore();
  }
});

btnCancel.addEventListener("click", () => {
  if (!busy) return;
  cancelled = true;
  hasRun = true;
  if (pending) {
    pending.reject(new Error("Cancelled"));
    pending = null;
  }
  for (const waiter of readyWaiters.splice(0)) waiter.reject(new Error("Cancelled"));
  recycleWorker();
  setStatus("Cancelling...");
});

// setStatus("Loading separation engine...");
setStatus("Choose a WAV or MP3 file");
refreshModelStore();

// ------------------------------------------------------------------
// Memory release when leaving the page
// ------------------------------------------------------------------
window.addEventListener("pagehide", () => {
  for (const url of objectUrls.splice(0)) URL.revokeObjectURL(url);
  if (worker) {
    worker.terminate();
    worker = null;
    workerReady = false;
  }
  for (const waiter of readyWaiters.splice(0)) waiter.reject(new Error("Page closed"));
});

window.addEventListener("pageshow", (e) => {
  if (e.persisted) {
    window.location.reload();
  }
});
