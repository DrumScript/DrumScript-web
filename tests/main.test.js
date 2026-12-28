"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, waitFor } = require("./helpers");

const SR = 44100;
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadMainPage({ missingFeature = false } = {}) {
  const state = { workers: [], events: [], created: [], revoked: [], timers: [] };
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
      state.opened = [];
      state.mailto = [];
      window.open = (url) => state.opened.push(url);
      const realClick = window.HTMLAnchorElement.prototype.click;
      window.HTMLAnchorElement.prototype.click = function () {
        if (String(this.href).startsWith("mailto:")) return state.mailto.push(this.href);
        return realClick.call(this);
      };
      const realSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...args) => {
        if (ms >= 60 * 1000) {
          state.timers.push({ fn, ms, cleared: false });
          return state.timers.length;
        }
        return realSetTimeout(fn, ms, ...args);
      };
      const realClearTimeout = window.clearTimeout.bind(window);
      window.clearTimeout = (id) => {
        if (typeof id === "number" && id >= 1 && id <= state.timers.length && state.timers[id - 1]) state.timers[id - 1].cleared = true;
        realClearTimeout(id);
      };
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

// async function readyPage(options) {
//   const page = loadMainPage(options);
//   await waitFor(() => page.state.workers.length === 1);
//   const worker = page.state.workers[0];
//   worker.onmessage({ data: { type: "ready" } });
//   return { page, worker };
// }
async function bootedPage(options) {
  const page = loadMainPage(options);
  await waitFor(() => /Choose a drum audio file/.test(banner(page).textContent));
  return page;
}

async function readyPage(options) {
  const page = await bootedPage(options);
  await loadAudio(page, 30);
  await waitFor(() => page.state.workers.length === 1);
  const worker = page.state.workers[0];
  worker.onmessage({ data: { type: "ready" } });
  return { page, worker };
}

async function loadAudio(page, seconds) {
  page.window.decodeAudioFile = async () => ({ samples: new Float32Array(Math.round(seconds * SR)), sr: SR });
  await page.window.handleFile({ name: "beat.wav" });
}

// function reply(worker, action, result) {
//   const request = worker.sent.find((m) => m.action === action && !m.answered);
//   request.answered = true;
//   worker.onmessage({ data: { id: request.id, action, result } });
// }
async function reply(page, worker, action, result) {
  await waitFor(() => !page.document.getElementById("preflight").hidden || worker.sent.some((m) => m.action === action && !m.answered));
  if (!page.document.getElementById("preflight").hidden) page.document.getElementById("btn-preflight-continue").click();
  const request = await waitFor(() => worker.sent.find((m) => m.action === action && !m.answered));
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
  // const page = loadMainPage();
  const page = await bootedPage();
  await loadAudio(page, 30);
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
  // const { page } = await readyPage();
  const page = await bootedPage();
  const btnTranscribe = page.document.getElementById("btn-transcribe");
  assert.equal(btnTranscribe.disabled, true);
  await loadAudio(page, 30);
  assert.equal(btnTranscribe.disabled, false);
  // assert.match(banner(page).textContent, /Audio loaded \(30\.0s\)\. Ready\./);
  page.state.workers[0].onmessage({ data: { type: "ready" } });
  assert.match(banner(page).textContent, /Audio loaded \(30\.0s\)\. Ready\./);
});

test("a file longer than 20 minutes is refused", async () => {
  // const { page } = await readyPage();
  const page = await bootedPage();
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
  // reply(worker, "transcribe", TRANSCRIPTION);
  await reply(page, worker, "transcribe", TRANSCRIPTION);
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
  // reply(worker, "transcribe", TRANSCRIPTION);
  await reply(page, worker, "transcribe", TRANSCRIPTION);
  await running;
  assert.equal(worker.sent.find((m) => m.action === "transcribe").payload.timeSig, "3/4");
});

test("a second run releases the download links from the first run", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  let running = page.window.handleTranscribe();
  // reply(worker, "transcribe", TRANSCRIPTION);
  await reply(page, worker, "transcribe", TRANSCRIPTION);
  await running;
  const firstUrls = page.state.created.slice();
  assert.equal(firstUrls.length, 3);
  running = page.window.handleTranscribe();
  // reply(worker, "transcribe", TRANSCRIPTION);
  await reply(page, worker, "transcribe", TRANSCRIPTION);
  await running;
  assert.deepEqual(page.state.revoked, firstUrls);
});

test("tempo detection shows the BPM and releases earlier download links", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  let running = page.window.handleTranscribe();
  // reply(worker, "transcribe", TRANSCRIPTION);
  await reply(page, worker, "transcribe", TRANSCRIPTION);
  await running;
  running = page.window.handleTempo();
  // reply(worker, "tempo", { bpm: 98.25 });
  await reply(page, worker, "tempo", { bpm: 98.25 });
  await running;
  assert.match(page.document.getElementById("output-content").textContent, /98\.3 BPM/);
  assert.deepEqual(page.state.revoked, page.state.created);
  assert.equal(page.state.events.at(-1).path, "tempo-complete");
});

test("an error from the worker is shown as text, not as HTML", async () => {
  const { page, worker } = await readyPage();
  await loadAudio(page, 30);
  const running = page.window.handleTranscribe();
  // const request = worker.sent.find((m) => m.action === "transcribe");
  await waitFor(() => !page.document.getElementById("preflight").hidden);
  page.document.getElementById("btn-preflight-continue").click();
  const request = await waitFor(() => worker.sent.find((m) => m.action === "transcribe"));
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
  // reply(worker, "transcribe", TRANSCRIPTION);
  await reply(page, worker, "transcribe", TRANSCRIPTION);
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
  // reply(worker, "transcribe", TRANSCRIPTION);
  await reply(page, worker, "transcribe", TRANSCRIPTION);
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
  // reply(worker, "transcribe", TRANSCRIPTION);
  await reply(page, worker, "transcribe", TRANSCRIPTION);
  await running;
  page.window.dispatchEvent(new page.window.Event("pagehide"));
  assert.equal(worker.terminated, true);
  assert.deepEqual(page.state.revoked, page.state.created);
});

test("opening the page loads no Python until a file is chosen", async () => {
  const page = await bootedPage();
  assert.equal(page.state.workers.length, 0);
  assert.match(banner(page).textContent, /Python loads when you choose a file/);
  await loadAudio(page, 30);
  assert.equal(page.state.workers.length, 1);
});

test("the first run shows the memory notice, and Go back does not run anything", async () => {
  const { page, worker } = await readyPage();
  const running = page.window.handleTranscribe();
  await waitFor(() => !page.document.getElementById("preflight").hidden);
  assert.match(page.document.getElementById("preflight-list").textContent, /up to 5 GB of memory/);
  assert.match(page.document.getElementById("preflight-list").textContent, /swap/);
  page.document.getElementById("btn-preflight-back").click();
  await running;
  assert.equal(worker.sent.some((m) => m.action === "transcribe"), false);
  assert.equal(page.document.getElementById("btn-transcribe").disabled, false);
});

test("the memory notice is shown only once per page visit", async () => {
  const { page, worker } = await readyPage();
  let running = page.window.handleTempo();
  await reply(page, worker, "tempo", { bpm: 100 });
  await running;
  running = page.window.handleTempo();
  await waitFor(() => worker.sent.filter((m) => m.action === "tempo").length === 2);
  assert.equal(page.document.getElementById("preflight").hidden, true);
  await reply(page, worker, "tempo", { bpm: 101 });
  await running;
});

test("Python is closed after 10 minutes without use and restarts when needed", async () => {
  const { page, worker } = await readyPage();
  let running = page.window.handleTempo();
  await reply(page, worker, "tempo", { bpm: 100 });
  await running;
  const idle = page.state.timers.filter((t) => !t.cleared).at(-1);
  assert.equal(idle.ms, 10 * 60 * 1000);
  idle.fn();
  assert.equal(worker.terminated, true);
  assert.match(banner(page).textContent, /Python was closed after 10 minutes without use/);
  assert.equal(page.document.getElementById("btn-tempo").disabled, false);

  running = page.window.handleTempo();
  await waitFor(() => page.state.workers.length === 2);
  const restarted = page.state.workers[1];
  assert.deepEqual(plain(restarted.sent[0]), { id: 0, action: "init" });
  restarted.onmessage({ data: { type: "ready" } });
  await reply(page, restarted, "tempo", { bpm: 102 });
  await running;
  assert.match(page.document.getElementById("output-content").textContent, /102\.0 BPM/);
});

async function transcribedPage() {
  const { page, worker } = await readyPage();
  const running = page.window.handleTranscribe();
  await reply(page, worker, "transcribe", TRANSCRIPTION);
  await running;
  return { page, worker };
}

test("the DrumScript version that Python installed is shown on the page and in the footer", async () => {
  const page = await bootedPage();
  await loadAudio(page, 30);
  await waitFor(() => page.state.workers.length === 1);
  page.state.workers[0].onmessage({ data: { type: "ready", drumscriptVersion: "0.4.1" } });
  const footer = page.document.getElementById("ds-version");
  const inline = page.document.querySelector(".ds-version-inline");
  assert.equal(footer.textContent, "v0.4.1");
  assert.equal(footer.dataset.source, "installed");
  assert.equal(inline.textContent, "v0.4.1");
});

test("every page shows the in-development note", () => {
  for (const file of ["index.html", "separate.html", "about.html", "faq.html", "developer.html"]) {
    const html = require("./helpers").readSource(file);
    // assert.match(html, /class="dev-banner"/, file);
    // assert.match(html, /In development[.:]/, file);
    const { JSDOM } = require("jsdom");
    const doc = new JSDOM(html).window.document;
    const announcement = doc.getElementById("dev-banner");
    assert.ok(announcement, file);
    assert.equal(doc.body.firstElementChild, announcement, file);
    assert.match(announcement.textContent, /In development:/, file);
    assert.ok(doc.getElementById("dev-banner-close"), file);
  }
});

test("the feedback box appears after a transcription and is hidden when a new file is loaded", async () => {
  const { page } = await transcribedPage();
  const feedback = page.document.getElementById("feedback");
  assert.equal(feedback.hidden, false);
  assert.equal(page.document.getElementById("btn-feedback-github").disabled, true);
  await loadAudio(page, 20);
  assert.equal(feedback.hidden, true);
});

test("Yes or No counts one anonymous event and cannot be counted twice", async () => {
  const { page } = await transcribedPage();
  const before = page.state.events.length;
  page.document.getElementById("btn-thumb-down").click();
  page.document.getElementById("btn-thumb-up").click();
  const added = page.state.events.slice(before).map((e) => e.path);
  assert.deepEqual(added, ["feedback-transcription-not-useful"]);
  assert.equal(page.document.getElementById("btn-thumb-down").getAttribute("aria-pressed"), "true");
  assert.match(page.document.getElementById("feedback-thanks").textContent, /counted anonymously/);
});

test("a comment is only sent when the user opens GitHub, and goes to DrumScript's Submit results form", async () => {
  const { page } = await transcribedPage();
  const text = page.document.getElementById("feedback-text");
  text.value = "The snare on beat 2 was missed";
  text.dispatchEvent(new page.window.Event("input"));
  assert.equal(page.state.opened.length, 0);
  page.document.getElementById("btn-feedback-github").click();
  assert.equal(page.state.opened.length, 1);
  const url = new URL(page.state.opened[0]);
  assert.equal(url.origin + url.pathname, "https://github.com/DrumScript/DrumScript/issues/new");
  assert.equal(url.searchParams.get("template"), "submit_results.yml");
  assert.equal(url.searchParams.get("summary"), "The snare on beat 2 was missed");
  assert.match(url.searchParams.get("detection-summary"), /Detected tempo: 120\.0 BPM/);
  assert.match(url.searchParams.get("detection-summary"), /Time signature: 4\/4/);
  assert.doesNotMatch(page.state.opened[0], /beat\.wav/);
});

test("the email option opens a message to the project address with the comment and details", async () => {
  const { page } = await transcribedPage();
  const text = page.document.getElementById("feedback-text");
  text.value = "Hi-hat written as ride";
  text.dispatchEvent(new page.window.Event("input"));
  page.document.getElementById("btn-feedback-email").click();
  assert.equal(page.state.mailto.length, 1);
  const mail = page.state.mailto[0];
  assert.ok(mail.startsWith("mailto:hello.drumscript@gmail.com?subject="));
  assert.match(decodeURIComponent(mail), /Hi-hat written as ride/);
  assert.match(decodeURIComponent(mail), /Onsets detected: 32/);
  assert.doesNotMatch(decodeURIComponent(mail), /beat\.wav/);
});
