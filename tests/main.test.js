"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, waitFor } = require("./helpers");

const SR = 44100;
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadMainPage({ missingFeature = false } = {}) {
  const state = { workers: [], events: [], created: [], revoked: [] };
  const page = loadPage("index.html", {
    beforeScripts(window) {
      class FakeWorker {
        constructor(url) {
          this.url = url;
          this.sent = [];
          this.terminated = false;
          state.workers.push(this);
        }
        postMessage(message) {
          this.sent.push(message);
        }
        terminate() {
          this.terminated = true;
        }
      }
      if (!missingFeature) window.Worker = FakeWorker;
      window.AudioContext = function AudioContext() {};
      window.OfflineAudioContext = function OfflineAudioContext() {};
      let next = 0;
      window.URL.createObjectURL = () => {
        const url = "blob:test/" + ++next;
        state.created.push(url);
        return url;
      };
      window.URL.revokeObjectURL = (url) => state.revoked.push(url);
      window.goatcounter = { count: (vars) => state.events.push(vars) };
    },
  });
  page.runScript("js/feature-detect.js");
  page.runScript("js/audio-io.js");
  page.runScript("js/main.js");
  return { ...page, state };
}

function banner(page) {
  return page.document.getElementById("status-banner");
}

async function readyPage(options) {
  const page = loadMainPage(options);
  await waitFor(() => page.state.workers.length === 1);
  const worker = page.state.workers[0];
  worker.onmessage({ data: { type: "ready" } });
  return { page, worker };
}

async function loadAudio(page, seconds) {
  page.window.decodeAudioFile = async () => ({ samples: new Float32Array(Math.round(seconds * SR)), sr: SR });
  await page.window.handleFile({ name: "beat.wav" });
}

function reply(worker, action, result) {
  const request = worker.sent.find((m) => m.action === action && !m.answered);
  request.answered = true;
  worker.onmessage({ data: { id: request.id, action, result } });
}

const TRANSCRIPTION = {
  tempo: 120,
  numOnsets: 32,
  numEvents: 30,
  files: { pdf: new ArrayBuffer(4), json: new ArrayBuffer(4), mid: new ArrayBuffer(4) },
};

test("boot starts the Pyodide worker and asks it to initialise", async () => {
  const page = loadMainPage();
  await waitFor(() => page.state.workers.length === 1);
  const worker = page.state.workers[0];
  assert.equal(worker.url, "js/pyodide-worker.js");
  assert.deepEqual(plain(worker.sent[0]), { id: 0, action: "init" });
});

test("boot shows a warning and starts no worker when a required feature is missing", async () => {
  const page = loadMainPage({ missingFeature: true });
  await waitFor(() => /missing/.test(banner(page).textContent));
  assert.match(banner(page).textContent, /Web Workers/);
  assert.ok(banner(page).classList.contains("error"));
  assert.equal(page.state.workers.length, 0);
});

test("the buttons stay disabled until the worker is ready and a file is loaded", async () => {
  const { page } = await readyPage();
  const btnTranscribe = page.document.getElementById("btn-transcribe");
  assert.equal(btnTranscribe.disabled, true);
  await loadAudio(page, 30);
  assert.equal(btnTranscribe.disabled, false);
  assert.match(banner(page).textContent, /Audio loaded \(30\.0s\)\. Ready\./);
});

test("a file longer than 20 minutes is refused", async () => {
  const { page } = await readyPage();
  await loadAudio(page, 21 * 60);
  assert.match(banner(page).textContent, /21\.0 minutes long/);
  assert.match(banner(page).textContent, /longer than 20 minutes are not accepted/);
  assert.ok(banner(page).classList.contains("error"));
  assert.equal(page.document.getElementById("btn-transcribe").disabled, true);
});

test("a file longer than 10 minutes is accepted with a warning", async () => {
  const { page } = await readyPage();
  await loadAudio(page, 11 * 60);
  assert.match(banner(page).textContent, /This is a long file/);
  assert.equal(page.document.getElementById("btn-transcribe").disabled, false);
});

test("transcription shows the results and one download link per file", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  const running = page.window.handleTranscribe();
  reply(worker, "transcribe", TRANSCRIPTION);
  await running;
  const sent = worker.sent.find((m) => m.action === "transcribe");
  assert.equal(sent.payload.timeSig, "4/4");
  assert.equal(sent.payload.sr, SR);
  const links = [...page.document.querySelectorAll("#output-content a[download]")].map((a) => a.getAttribute("download"));
  assert.deepEqual(links, ["transcription.pdf", "transcription.json", "transcription.mid"]);
  assert.match(page.document.getElementById("output-content").textContent, /120\.0 BPM/);
  assert.deepEqual(plain(page.state.events.at(-1)), { path: "transcribe-complete", title: "Transcription complete (4/4)", event: true });
});

test("the time signature chosen on the page is sent to the worker", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  page.document.querySelector('input[name="time-sig"][value="3/4"]').checked = true;
  const running = page.window.handleTranscribe();
  reply(worker, "transcribe", TRANSCRIPTION);
  await running;
  assert.equal(worker.sent.find((m) => m.action === "transcribe").payload.timeSig, "3/4");
});

test("a second run releases the download links from the first run", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  let running = page.window.handleTranscribe();
  reply(worker, "transcribe", TRANSCRIPTION);
  await running;
  const firstUrls = page.state.created.slice();
  assert.equal(firstUrls.length, 3);
  running = page.window.handleTranscribe();
  reply(worker, "transcribe", TRANSCRIPTION);
  await running;
  assert.deepEqual(page.state.revoked, firstUrls);
});

test("tempo detection shows the BPM and releases earlier download links", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  let running = page.window.handleTranscribe();
  reply(worker, "transcribe", TRANSCRIPTION);
  await running;
  running = page.window.handleTempo();
  reply(worker, "tempo", { bpm: 98.25 });
  await running;
  assert.match(page.document.getElementById("output-content").textContent, /98\.3 BPM/);
  assert.deepEqual(page.state.revoked, page.state.created);
  assert.equal(page.state.events.at(-1).path, "tempo-complete");
});

test("an error from the worker is shown as text, not as HTML", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  const running = page.window.handleTranscribe();
  const request = worker.sent.find((m) => m.action === "transcribe");
  worker.onmessage({ data: { id: request.id, error: "<img src=x onerror=alert(1)>" } });
  await running;
  const output = page.document.getElementById("output-content");
  assert.equal(output.querySelector("img"), null);
  assert.match(output.textContent, /<img src=x onerror=alert\(1\)>/);
  assert.equal(page.state.events.at(-1).path, "transcribe-error");
});

test("loading a new file clears the old results and releases their links", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  const running = page.window.handleTranscribe();
  reply(worker, "transcribe", TRANSCRIPTION);
  await running;
  await loadAudio(page, 20);
  assert.equal(page.document.getElementById("output-content").innerHTML, "");
  assert.equal(page.document.getElementById("output-panel").classList.contains("visible"), false);
  assert.deepEqual(page.state.revoked, page.state.created);
});

test("clicking a download link counts a download event with the file type only", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  const running = page.window.handleTranscribe();
  reply(worker, "transcribe", TRANSCRIPTION);
  await running;
  const link = page.document.querySelector('#output-content a[download="transcription.mid"]');
  link.addEventListener("click", (e) => e.preventDefault());
  link.click();
  assert.deepEqual(plain(page.state.events.at(-1)), { path: "download-mid", title: "Download MID", event: true });
});

test("leaving the page stops the worker and releases the download links", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  const running = page.window.handleTranscribe();
  reply(worker, "transcribe", TRANSCRIPTION);
  await running;
  page.window.dispatchEvent(new page.window.Event("pagehide"));
  assert.equal(worker.terminated, true);
  assert.deepEqual(page.state.revoked, page.state.created);
});
