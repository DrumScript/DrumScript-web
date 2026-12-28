// js/main.js
// ---------------------------------------------------------------
// UI logic for DrumScript-web.
// Wires up file upload, buttons, and the Pyodide Web Worker.
// ---------------------------------------------------------------

"use strict";

// ------------------------------------------------------------------
// 1. DOM references
// ------------------------------------------------------------------

const statusBanner = document.getElementById("status-banner");
const uploadCard = document.getElementById("upload-card");
const fileInput = document.getElementById("file-input");
const fileNameEl = document.getElementById("file-name");
const btnTempo = document.getElementById("btn-tempo");
const btnTranscribe = document.getElementById("btn-transcribe");
const progressWrap = document.getElementById("progress-wrap");
const progressBar = document.getElementById("progress-bar");
const outputPanel = document.getElementById("output-panel");
const outputContent = document.getElementById("output-content");
const preflightEl = document.getElementById("preflight");
const preflightList = document.getElementById("preflight-list");
const btnPreflightContinue = document.getElementById("btn-preflight-continue");
const btnPreflightBack = document.getElementById("btn-preflight-back");
const feedbackEl = document.getElementById("feedback");
const btnThumbUp = document.getElementById("btn-thumb-up");
const btnThumbDown = document.getElementById("btn-thumb-down");
const feedbackThanks = document.getElementById("feedback-thanks");
const feedbackText = document.getElementById("feedback-text");
const btnFeedbackGithub = document.getElementById("btn-feedback-github");
const btnFeedbackEmail = document.getElementById("btn-feedback-email");

// ------------------------------------------------------------------
// 2. State
// ------------------------------------------------------------------

let worker = null;          // Pyodide Web Worker
let workerReady = false;
let audioData = null;       // Float32Array of decoded audio
// let audioSr = 22050;        // sample rate after decode
let audioSr = 44100;        // sample rate after decode (matches DrumScript SAMPLE_RATE)
let messageId = 0;          // incrementing ID for worker messages
const pendingCalls = {};    // id -> { resolve, reject }
let resultUrls = [];
const WARN_MINUTES = 10;
const MAX_MINUTES = 20;
const IDLE_RELEASE_MINUTES = 10;
const MEMORY_NOTE =
  "Tempo detection and transcription run Python in your browser and can use up to 5 GB of memory. " +
  "If your computer runs short of memory, it uses swap (space on its disk) instead, which slows it down. " +
  "Close other apps and browser tabs first. Python is closed after " + IDLE_RELEASE_MINUTES +
  " minutes without use, and when you leave the page, which frees the memory.";
let featuresOk = false;
let workerReadyPromise = null;
let resolveWorkerReady = null;
let rejectWorkerReady = null;
let idleTimer = null;
let memoryNoticeAccepted = false;
const FEEDBACK_EMAIL = "hello.drumscript@gmail.com";
const RESULTS_ISSUE_URL = "https://github.com/DrumScript/DrumScript/issues/new";
let lastRun = null;
let feedbackRating = null;

// ------------------------------------------------------------------
// 3. Worker setup
// ------------------------------------------------------------------

function initWorker() {
  workerReadyPromise = new Promise(function (resolve, reject) {
    resolveWorkerReady = resolve;
    rejectWorkerReady = reject;
  });
  worker = new Worker("js/pyodide-worker.js");

  worker.onmessage = function (e) {
    const msg = e.data;

    // Status updates (progress text)
    if (msg.type === "status") {
      statusBanner.textContent = msg.message;
      return;
    }

    // Worker finished initialising
    if (msg.type === "ready") {
      workerReady = true;
      if (msg.drumscriptVersion) showInstalledVersion(msg.drumscriptVersion);
      // statusBanner.textContent =
      //   "Ready -- upload an audio file to begin.";
      statusBanner.textContent = audioData
        ? "Audio loaded (" + (audioData.length / audioSr).toFixed(1) + "s). Ready."
        : "Ready -- upload an audio file to begin.";
      statusBanner.classList.add("ready");
      enableButtons();
      if (resolveWorkerReady) resolveWorkerReady();
      return;
    }

    // Response to a callWorker() request
    const pending = pendingCalls[msg.id];
    if (!pending) return;
    delete pendingCalls[msg.id];

    if (msg.error) {
      pending.reject(new Error(msg.error));
    } else {
      pending.resolve(msg.result);
    }
  };

  worker.onerror = function (err) {
    statusBanner.textContent =
      "Worker error: " + (err.message || "unknown");
    statusBanner.classList.add("error");
    if (rejectWorkerReady) rejectWorkerReady(new Error(err.message || "Worker error"));
  };

  // Kick off Pyodide loading
  worker.postMessage({ id: 0, action: "init" });
}

/**
 * Send a message to the worker and return a Promise that
 * resolves when the worker replies with the matching id.
 */
function showInstalledVersion(version) {
  const targets = [document.getElementById("ds-version")].concat(
    Array.prototype.slice.call(document.querySelectorAll(".ds-version-inline"))
  );
  for (const el of targets) {
    if (!el) continue;
    el.textContent = "v" + version;
    el.dataset.source = "installed";
    el.title = "Installed from PyPI when Python loaded";
  }
}

function ensureWorker() {
  if (!worker) initWorker();
  return workerReadyPromise;
}

function releaseWorker() {
  clearTimeout(idleTimer);
  idleTimer = null;
  if (!worker) return;
  worker.terminate();
  worker = null;
  workerReady = false;
  workerReadyPromise = null;
  for (const id of Object.keys(pendingCalls)) {
    pendingCalls[id].reject(new Error("Python was closed"));
    delete pendingCalls[id];
  }
}

function scheduleIdleRelease() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(function () {
    releaseWorker();
    statusBanner.classList.remove("ready");
    statusBanner.textContent =
      "Python was closed after " + IDLE_RELEASE_MINUTES + " minutes without use, to free memory. " +
      "It will load again when you press a button.";
  }, IDLE_RELEASE_MINUTES * 60 * 1000);
}

function confirmMemoryUse() {
  if (memoryNoticeAccepted) return Promise.resolve(true);
  return new Promise(function (resolve) {
    preflightList.innerHTML = "<li>" + MEMORY_NOTE + "</li>";
    preflightEl.hidden = false;
    disableButtons();
    function finish(answer) {
      preflightEl.hidden = true;
      btnPreflightContinue.onclick = null;
      btnPreflightBack.onclick = null;
      if (answer) memoryNoticeAccepted = true;
      enableButtons();
      resolve(answer);
    }
    btnPreflightContinue.onclick = function () { finish(true); };
    btnPreflightBack.onclick = function () { finish(false); };
    btnPreflightContinue.focus();
  });
}

function callWorker(action, payload) {
  return new Promise(function (resolve, reject) {
    const id = ++messageId;
    pendingCalls[id] = { resolve, reject };
    worker.postMessage({ id, action, payload });
  });
}

// ------------------------------------------------------------------
// 4. File upload handling
// ------------------------------------------------------------------

// Click on card opens the hidden file input
uploadCard.addEventListener("click", function () {
  fileInput.click();
});

// Drag-and-drop
uploadCard.addEventListener("dragover", function (e) {
  e.preventDefault();
  uploadCard.classList.add("dragover");
});

uploadCard.addEventListener("dragleave", function () {
  uploadCard.classList.remove("dragover");
});

uploadCard.addEventListener("drop", function (e) {
  e.preventDefault();
  uploadCard.classList.remove("dragover");
  if (e.dataTransfer.files.length > 0) {
    handleFile(e.dataTransfer.files[0]);
  }
});

fileInput.addEventListener("change", function () {
  if (fileInput.files.length > 0) {
    handleFile(fileInput.files[0]);
  }
});

async function handleFile(file) {
  fileNameEl.textContent = file.name;
  clearOutput();

  // Disable buttons while decoding
  disableButtons();
  statusBanner.textContent = "Decoding audio...";
  statusBanner.className = "";

  try {
    const decoded = await decodeAudioFile(file);
    const minutes = decoded.samples.length / decoded.sr / 60;
    if (minutes > MAX_MINUTES) {
      audioData = null;
      statusBanner.textContent =
        "This file is " + minutes.toFixed(1) + " minutes long. Files longer than " + MAX_MINUTES +
        " minutes are not accepted, because they need more memory than most computers can give a browser tab. " +
        "Cut it into shorter sections and try again.";
      statusBanner.classList.add("error");
      return;
    }
    audioData = decoded.samples;
    audioSr = decoded.sr;
    if (featuresOk) {
      ensureWorker().catch(function () {});
    }
    statusBanner.textContent =
      "Audio loaded (" +
      (audioData.length / audioSr).toFixed(1) +
      "s). Ready.";
    if (minutes > WARN_MINUTES) {
      statusBanner.textContent +=
        " This is a long file, so transcription may take several minutes and use a lot of memory.";
    }
    statusBanner.classList.add("ready");
    enableButtons();
  } catch (err) {
    statusBanner.textContent =
      "Failed to decode audio: " + err.message;
    statusBanner.classList.add("error");
  }
}

// ------------------------------------------------------------------
// 5. Button handlers
// ------------------------------------------------------------------

btnTempo.addEventListener("click", handleTempo);
btnTranscribe.addEventListener("click", handleTranscribe);

async function handleTempo() {
  // if (!audioData || !workerReady) return;
  if (!audioData) return;
  if (!(await confirmMemoryUse())) return;

  disableButtons();
  hideFeedback();
  showProgress(30);

  try {
    await ensureWorker();
    clearTimeout(idleTimer);
    const result = await callWorker("tempo", {
      audioData: audioData,
      sr: audioSr,
    });
    showProgress(100);
    setResultUrls([]);
    showOutput(
      '<div class="result-row">' +
      "<span>Estimated tempo</span>" +
      "<strong>" +
      result.bpm.toFixed(1) +
      " BPM</strong>" +
      "</div>"
    );
    countEvent("tempo-complete", "Tempo detection complete");
    showFeedback({ action: "tempo", bpm: result.bpm });
  } catch (err) {
    countEvent("tempo-error", "Tempo detection error");
    showOutput(
      '<p style="color:#f44336">Error: ' +
      escapeHtml(err.message) +
      "</p>"
    );
  } finally {
    hideProgress();
    enableButtons();
    if (worker) scheduleIdleRelease();
  }
}

async function handleTranscribe() {
  // if (!audioData || !workerReady) return;
  if (!audioData) return;
  if (!(await confirmMemoryUse())) return;

  // Read selected time signature
  const timeSigEl = document.querySelector(
    'input[name="time-sig"]:checked'
  );
  const timeSig = timeSigEl ? timeSigEl.value : "4/4";

  disableButtons();
  hideFeedback();
  showProgress(20);

  try {
    await ensureWorker();
    clearTimeout(idleTimer);
    const result = await callWorker("transcribe", {
      audioData: audioData,
      sr: audioSr,
      timeSig: timeSig,
    });

    showProgress(90);

    // Build output HTML with download links
    let html =
      '<div class="result-row">' +
      "<span>Tempo</span>" +
      "<strong>" +
      result.tempo.toFixed(1) +
      " BPM</strong>" +
      "</div>" +
      '<div class="result-row">' +
      "<span>Onsets detected</span>" +
      "<strong>" +
      result.numOnsets +
      "</strong>" +
      "</div>" +
      '<div class="result-row">' +
      "<span>Events classified</span>" +
      "<strong>" +
      result.numEvents +
      "</strong>" +
      "</div>";

    // Create download links for each output file
    const fileTypes = {
      pdf: {
        label: "PDF Sheet Music",
        mime: "application/pdf",
        ext: "pdf",
      },
      json: {
        label: "JSON Data",
        mime: "application/json",
        ext: "json",
      },
      mid: {
        label: "MIDI File",
        mime: "audio/midi",
        ext: "mid",
      },
    };

    const newUrls = [];
    for (const [key, info] of Object.entries(fileTypes)) {
      if (result.files[key]) {
        const blob = new Blob(
          [result.files[key]],
          { type: info.mime }
        );
        const url = URL.createObjectURL(blob);
        newUrls.push(url);
        html +=
          '<div class="result-row">' +
          "<span>" +
          info.label +
          "</span>" +
          '<a href="' +
          url +
          '" download="transcription.' +
          info.ext +
          '">Download</a>' +
          "</div>";
      }
    }

    showProgress(100);
    showOutput(html);
    setResultUrls(newUrls);
    countEvent("transcribe-complete", "Transcription complete (" + timeSig + ")");
    showFeedback({
      action: "transcribe",
      timeSig: timeSig,
      bpm: result.tempo,
      numOnsets: result.numOnsets,
      numEvents: result.numEvents,
    });
  } catch (err) {
    countEvent("transcribe-error", "Transcription error");
    showOutput(
      '<p style="color:#f44336">Error: ' +
      escapeHtml(err.message) +
      "</p>"
    );
  } finally {
    hideProgress();
    enableButtons();
    if (worker) scheduleIdleRelease();
  }
}

// ------------------------------------------------------------------
// 6. UI helpers
// ------------------------------------------------------------------

function enableButtons() {
  // const ready = workerReady && audioData !== null;
  const ready = featuresOk && audioData !== null && preflightEl.hidden;
  btnTempo.disabled = !ready;
  btnTranscribe.disabled = !ready;
}

function disableButtons() {
  btnTempo.disabled = true;
  btnTranscribe.disabled = true;
}

function showProgress(pct) {
  progressWrap.classList.add("visible");
  progressBar.style.width = pct + "%";
}

function hideProgress() {
  // Small delay so 100% is visible briefly
  setTimeout(function () {
    progressWrap.classList.remove("visible");
    progressBar.style.width = "0%";
  }, 400);
}

function showOutput(html) {
  outputContent.innerHTML = html;
  outputPanel.classList.add("visible");
}

function setResultUrls(urls) {
  for (const url of resultUrls) {
    URL.revokeObjectURL(url);
  }
  resultUrls = urls;
}

function clearOutput() {
  setResultUrls([]);
  outputContent.innerHTML = "";
  outputPanel.classList.remove("visible");
  hideFeedback();
}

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
  countEvent("feedback-transcription-" + rating, "Transcription rated " + rating.replace("-", " "));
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
  const lines = [];
  lines.push("Tool: DrumScript-web (" + (lastRun.action === "tempo" ? "Detect Tempo" : "Transcribe") + ")");
  lines.push("DrumScript version: " + ((versionEl && versionEl.textContent) || "unknown"));
  if (lastRun.timeSig) lines.push("Time signature: " + lastRun.timeSig);
  if (typeof lastRun.bpm === "number") lines.push("Detected tempo: " + lastRun.bpm.toFixed(1) + " BPM");
  if (typeof lastRun.numOnsets === "number") lines.push("Onsets detected: " + lastRun.numOnsets);
  if (typeof lastRun.numEvents === "number") lines.push("Events classified: " + lastRun.numEvents);
  if (feedbackRating) lines.push("Rating: " + feedbackRating.replace("-", " "));
  lines.push("Browser: " + navigator.userAgent);
  return lines;
}

function feedbackComment() {
  return feedbackText.value.trim();
}

function githubFeedbackUrl() {
  const details = feedbackDetails();
  const comment = feedbackComment();
  const params = new URLSearchParams();
  params.set("template", "submit_results.yml");
  params.set("title", "[RESULTS] DrumScript-web: " + (comment ? comment.slice(0, 60) : "feedback on a " + lastRun.action + " result"));
  params.set("summary", comment || "Feedback from DrumScript-web.");
  params.set("command-run", "DrumScript-web in the browser (Pyodide), " + details[0].replace("Tool: DrumScript-web ", ""));
  params.set("environment", details.filter((l) => /^(DrumScript version|Browser):/.test(l)).join("\n"));
  params.set("detection-summary", details.filter((l) => /^(Time signature|Detected tempo|Onsets|Events|Rating):/.test(l)).join("\n"));
  return RESULTS_ISSUE_URL + "?" + params.toString();
}

function emailFeedbackUrl() {
  const body = [feedbackComment() || "(no comment)", "", "---"].concat(feedbackDetails()).join("\n");
  return "mailto:" + FEEDBACK_EMAIL +
    "?subject=" + encodeURIComponent("DrumScript-web feedback: " + lastRun.action) +
    "&body=" + encodeURIComponent(body);
}

btnThumbUp.addEventListener("click", function () { rateResult("useful"); });
btnThumbDown.addEventListener("click", function () { rateResult("not-useful"); });
feedbackText.addEventListener("input", updateFeedbackButtons);
btnFeedbackGithub.addEventListener("click", function () {
  if (!lastRun) return;
  window.open(githubFeedbackUrl(), "_blank", "noopener");
});
btnFeedbackEmail.addEventListener("click", function () {
  if (!lastRun) return;
  const link = document.createElement("a");
  link.href = emailFeedbackUrl();
  link.click();
});

function countEvent(name, title) {
  if (window.goatcounter && typeof window.goatcounter.count === "function") {
    window.goatcounter.count({ path: name, title: title || name, event: true });
  }
}

outputContent.addEventListener("click", function (e) {
  const link = e.target.closest("a[download]");
  if (!link) return;
  const ext = (link.getAttribute("download") || "").split(".").pop().toLowerCase();
  countEvent("download-" + ext, "Download " + ext.toUpperCase());
});

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

// ------------------------------------------------------------------
// 7. Boot sequence
// ------------------------------------------------------------------

(async function boot() {
  // 1. Check browser capabilities
  const caps = await detectCapabilities();
  const warning = capabilityWarning(caps);

  if (warning) {
    statusBanner.textContent = warning;
    statusBanner.classList.add("error");
    return; // Don't even try to load Pyodide
  }

  featuresOk = true;
  statusBanner.textContent = "Choose a drum audio file to begin. Python loads when you choose a file.";

  // Previous version started loading Pyodide as soon as the page opened:
  // // 2. Start the worker (begins loading Pyodide)
  // initWorker();
})();

// ------------------------------------------------------------------
// 8. Memory release when leaving the page
// ------------------------------------------------------------------

window.addEventListener("pagehide", function () {
  setResultUrls([]);
  // if (worker) {
  //   worker.terminate();
  //   worker = null;
  //   workerReady = false;
  // }
  releaseWorker();
});

window.addEventListener("pageshow", function (e) {
  if (e.persisted) {
    window.location.reload();
  }
});
