"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, waitFor } = require("./helpers");

const MINUTE = 60;

function fakeCaches(entries = 0) {
  const caches = {
    deleted: [],
    count: entries,
    async has() {
      return caches.count > 0;
    },
    async open() {
      return { keys: async () => new Array(caches.count).fill({}) };
    },
    async delete(name) {
      caches.deleted.push(name);
      caches.count = 0;
      return true;
    },
  };
  return caches;
}

async function openPage({
  durationSec = 3 * MINUTE,
  modelStored = true,
  deviceMemory,
  userAgent,
  missingFeature = false,
  storageFreeMb = 10000,
} = {}) {
  const state = { workers: [], events: [], revoked: [], caches: fakeCaches(modelStored ? 1 : 0) };
  const page = loadPage("separate.html", {
    beforeScripts(window) {
      class FakeWorker {
        constructor(url, options) {
          this.url = url;
          this.options = options;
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
      window.OfflineAudioContext = class {
        constructor(channels, length) {
          this.length = length;
        }
        async decodeAudioData() {
          return { length: 4 };
        }
        createBufferSource() {
          return { connect() {}, start() {} };
        }
        get destination() {
          return {};
        }
        async startRendering() {
          return { getChannelData: () => new Float32Array(4) };
        }
      };
      window.Audio = class {
        set src(value) {
          this._src = value;
          setTimeout(() => {
            this.duration = durationSec;
            if (this.onloadedmetadata) this.onloadedmetadata();
          }, 0);
        }
        removeAttribute() {}
      };
      window.caches = state.caches;
      window.URL.createObjectURL = () => "blob:test";
      window.URL.revokeObjectURL = (url) => state.revoked.push(url);
      window.goatcounter = { count: (vars) => state.events.push(JSON.parse(JSON.stringify(vars))) };
      state.opened = [];
      window.open = (url) => state.opened.push(url);
      Object.defineProperty(window.navigator, "storage", {
        value: { estimate: async () => ({ quota: storageFreeMb * 1e6, usage: 0 }) },
      });
      if (deviceMemory !== undefined) Object.defineProperty(window.navigator, "deviceMemory", { value: deviceMemory });
      if (userAgent !== undefined) Object.defineProperty(window.navigator, "userAgent", { value: userAgent });
      window.console = { ...console, log() {}, warn() {}, error() {} };
    },
  });
  page.runScript("js/feature-detect.js");
  await page.runModule("js/separate.js");
  const $ = (id) => page.document.getElementById(id);
  // if (!missingFeature) {
  //   await waitFor(() => state.workers.length === 1);
  //   state.workers[0].onmessage({ data: { type: "ready" } });
  // }
  await waitFor(() => !/Checking/.test($("model-store-status").textContent));
  return { ...page, state, $ };
}

function chooseFile(page, { name = "song.wav", sizeMb = 30 } = {}) {
  const file = { name, size: sizeMb * 1e6, type: "audio/wav", arrayBuffer: async () => new ArrayBuffer(8) };
  const input = page.$("file-input");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new page.window.Event("change"));
}

function currentWorker(page) {
  return page.state.workers.at(-1);
}

// async function startRun(page) {
//   page.$("btn-separate").click();
//   await waitFor(() => currentWorker(page).sent.length > 0 || !page.$("preflight").hidden || /not accepted/.test(page.$("status-banner").textContent));
// }
async function startRun(page) {
  page.$("btn-separate").click();
  await waitFor(() => (currentWorker(page) && currentWorker(page).sent.length > 0) || !page.$("preflight").hidden
    || /not accepted/.test(page.$("status-banner").textContent));
}

async function continueRun(page) {
  if (!page.$("preflight").hidden) page.$("btn-preflight-continue").click();
  const worker = await waitFor(() => {
    const w = currentWorker(page);
    return w && !w.terminated && w;
  });
  if (!worker.readySent) {
    worker.readySent = true;
    worker.onmessage({ data: { type: "ready" } });
  }
  await waitFor(() => worker.sent.length > 0);
  return worker;
}

function finishRun(page, target = "drums") {
  const worker = currentWorker(page);
  worker.onmessage({
    data: {
      type: "result",
      stemBlob: new page.window.Blob(["stem"]),
      backingBlob: new page.window.Blob(["backing"]),
      info: { target, format: "wav", backend: "WebGPU", gainDb: 0, separateMs: 1000, encodeMs: 10, modelMs: 0, fromCache: true },
    },
  });
}

test("the page shows that no model is stored and disables the remove button", async () => {
  const page = await openPage({ modelStored: false });
  assert.equal(page.$("model-store-status").textContent, "No model stored in this browser.");
  assert.equal(page.$("btn-remove-model").disabled, true);
});

test("the page shows a stored model and lets the user remove it", async () => {
  const page = await openPage({ modelStored: true });
  assert.match(page.$("model-store-status").textContent, /Demucs model stored in this browser/);
  assert.equal(page.$("btn-remove-model").disabled, false);
  page.$("btn-remove-model").click();
  await waitFor(() => /Model removed/.test(page.$("model-store-status").textContent));
  assert.deepEqual(page.state.caches.deleted, ["drumscript-models-v1"]);
  assert.equal(page.$("btn-remove-model").disabled, true);
  assert.equal(page.state.events.at(-1).path, "model-removed");
});

test("a song longer than 20 minutes is refused before anything is decoded", async () => {
  const page = await openPage({ durationSec: 21 * MINUTE });
  chooseFile(page);
  await startRun(page);
  assert.match(page.$("status-banner").textContent, /21\.0 minutes long/);
  assert.match(page.$("status-banner").textContent, /longer than 20 minutes are not accepted/);
  // assert.equal(currentWorker(page).sent.length, 0);
  assert.equal(page.state.workers.length, 0);
  assert.equal(page.$("preflight").hidden, true);
  assert.equal(page.$("btn-separate").disabled, false);
});

test("a file larger than 500 MB is refused", async () => {
  const page = await openPage();
  chooseFile(page, { sizeMb: 600 });
  await startRun(page);
  assert.match(page.$("status-banner").textContent, /larger than 500 MB are not accepted/);
  // assert.equal(currentWorker(page).sent.length, 0);
  assert.equal(page.state.workers.length, 0);
});

test("a long song and the first model download need confirmation, and Go back cancels", async () => {
  const page = await openPage({ durationSec: 11 * MINUTE, modelStored: false });
  chooseFile(page);
  await startRun(page);
  const notes = [...page.document.querySelectorAll("#preflight-list li")].map((li) => li.textContent);
  // assert.equal(notes.length, 2);
  // assert.match(notes[0], /11\.0 minutes long/);
  // assert.match(notes[1], /about 180 MB/);
  assert.equal(notes.length, 3);
  assert.match(notes[0], /up to 5 GB of memory/);
  assert.match(notes[1], /11\.0 minutes long/);
  assert.match(notes[2], /about 180 MB/);
  page.$("btn-preflight-back").click();
  await waitFor(() => page.$("status-banner").textContent === "Not started.");
  // assert.equal(currentWorker(page).sent.length, 0);
  assert.equal(page.state.workers.length, 0);
  assert.equal(page.$("preflight").hidden, true);
});

test("Continue starts the run with the chosen part and format", async () => {
  const page = await openPage({ modelStored: false });
  chooseFile(page);
  page.document.querySelector('input[name="target"][value="bass"]').checked = true;
  page.document.querySelector('input[name="out-format"][value="mp3"]').checked = true;
  await startRun(page);
  // page.$("btn-preflight-continue").click();
  // await waitFor(() => currentWorker(page).sent.length === 1);
  await continueRun(page);
  const message = currentWorker(page).sent[0];
  assert.equal(message.action, "separate");
  assert.equal(message.target, "bass");
  assert.equal(message.format, "mp3");
  assert.equal(page.$("btn-cancel").hidden, false);
});

test("low memory and phones are warned about before a run", async () => {
  const page = await openPage({ deviceMemory: 4, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile" });
  chooseFile(page);
  await startRun(page);
  const notes = [...page.document.querySelectorAll("#preflight-list li")].map((li) => li.textContent).join(" ");
  assert.match(notes, /4 GB of memory or less/);
  assert.match(notes, /phone or tablet/);
});

// test("a short song on a desktop with the model stored starts without a confirmation", async () => {
//   const page = await openPage({ deviceMemory: 16 });
//   chooseFile(page);
//   await startRun(page);
//   assert.equal(page.$("preflight").hidden, true);
//   assert.equal(currentWorker(page).sent.length, 1);
// });
test("a short song on a desktop with the model stored shows only the memory notice, and only on the first run", async () => {
  const page = await openPage({ deviceMemory: 16 });
  chooseFile(page);
  await startRun(page);
  const notes = [...page.document.querySelectorAll("#preflight-list li")].map((li) => li.textContent);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /up to 5 GB of memory/);
  await continueRun(page);
  finishRun(page, "drums");
  await waitFor(() => page.$("status-banner").textContent === "Done");
  await startRun(page);
  assert.equal(page.$("preflight").hidden, true);
  await continueRun(page);
  assert.equal(currentWorker(page).sent.length, 1);
});

test("low browser storage is mentioned before the first model download", async () => {
  const page = await openPage({ modelStored: false, storageFreeMb: 100 });
  chooseFile(page);
  await startRun(page);
  const notes = page.$("preflight-list").textContent;
  assert.match(notes, /may not be enough browser storage/);
});

test("bass results are labelled and named as bass, and the used worker is replaced", async () => {
  const page = await openPage();
  chooseFile(page, { name: "My Song.wav" });
  page.document.querySelector('input[name="target"][value="bass"]').checked = true;
  await startRun(page);
  // const usedWorker = currentWorker(page);
  const usedWorker = await continueRun(page);
  finishRun(page, "bass");
  await waitFor(() => page.$("status-banner").textContent === "Done");
  const links = [...page.document.querySelectorAll("#output-content a[download]")].map((a) => a.getAttribute("download"));
  assert.deepEqual(links, ["My Song_bass.wav", "My Song_no_bass.wav"]);
  assert.match(page.$("output-content").textContent, /Bass stem/);
  assert.match(page.$("output-content").textContent, /Backing track \(no bass\)/);
  assert.equal(usedWorker.terminated, true);
  // assert.equal(page.state.workers.length, 2);
  assert.equal(page.state.workers.length, 1);
  assert.deepEqual(page.state.events.at(-1), { path: "separation-complete", title: "Separation complete (bass, WebGPU, wav)", event: true });
  assert.equal(page.$("btn-cancel").hidden, true);
});

test("download events name the part and format but not the file", async () => {
  const page = await openPage();
  chooseFile(page);
  await startRun(page);
  await continueRun(page);
  finishRun(page, "drums");
  await waitFor(() => page.$("status-banner").textContent === "Done");
  const output = page.$("output-content");
  const cases = [
    ["My Song_drums.wav", "download-drums-wav"],
    ["My Song_no_drums.wav", "download-backing-no-drums-wav"],
    ["My Song_bass.mp3", "download-bass-mp3"],
    ["My Song_no_bass.mp3", "download-backing-no-bass-mp3"],
  ];
  for (const [file, expected] of cases) {
    const link = page.document.createElement("a");
    link.setAttribute("download", file);
    link.addEventListener("click", (e) => e.preventDefault());
    output.appendChild(link);
    link.click();
    const event = page.state.events.at(-1);
    assert.equal(event.path, expected);
    assert.doesNotMatch(event.title, /My Song/);
  }
});

test("Cancel stops the run, replaces the worker and lets the user run again", async () => {
  const page = await openPage();
  chooseFile(page);
  await startRun(page);
  // const running = currentWorker(page);
  const running = await continueRun(page);
  page.$("btn-cancel").click();
  await waitFor(() => /Cancelled/.test(page.$("status-banner").textContent));
  assert.equal(running.terminated, true);
  assert.equal(page.state.events.at(-1).path, "separation-cancelled");
  assert.equal(page.$("btn-cancel").hidden, true);
  // currentWorker(page).onmessage({ data: { type: "ready" } });
  assert.equal(page.$("btn-separate").disabled, false);
});

test("a browser missing a required feature gets a warning and no worker", async () => {
  const page = await openPage({ missingFeature: true });
  await waitFor(() => /missing/.test(page.$("status-banner").textContent));
  assert.match(page.$("status-banner").textContent, /Web Workers/);
  assert.equal(page.state.workers.length, 0);
});

test("leaving the page stops the worker and releases the result links", async () => {
  const page = await openPage();
  chooseFile(page);
  await startRun(page);
  await continueRun(page);
  finishRun(page, "drums");
  await waitFor(() => page.$("status-banner").textContent === "Done");
  // const worker = currentWorker(page);
  page.$("btn-separate").click();
  const worker = await continueRun(page);
  page.window.dispatchEvent(new page.window.Event("pagehide"));
  assert.equal(worker.terminated, true);
  assert.equal(page.state.revoked.filter((u) => u === "blob:test").length >= 2, true);
});

test("opening the page starts no worker; it starts when Separate is pressed", async () => {
  const page = await openPage();
  assert.equal(page.state.workers.length, 0);
  chooseFile(page);
  assert.equal(page.state.workers.length, 0);
  await startRun(page);
  await continueRun(page);
  assert.equal(page.state.workers.length, 1);
  assert.equal(page.state.workers[0].options.type, "module");
});

test("Cancel while the engine is still starting stops cleanly", async () => {
  const page = await openPage();
  chooseFile(page);
  await startRun(page);
  page.$("btn-preflight-continue").click();
  const worker = await waitFor(() => currentWorker(page));
  page.$("btn-cancel").click();
  await waitFor(() => /Cancelled/.test(page.$("status-banner").textContent));
  assert.equal(worker.terminated, true);
  assert.equal(worker.sent.length, 0);
  assert.equal(page.$("btn-separate").disabled, false);
});

test("after a separation, feedback goes to DrumScript-web and the rating counts once", async () => {
  const page = await openPage();
  chooseFile(page, { name: "My Song.wav" });
  page.document.querySelector('input[name="target"][value="bass"]').checked = true;
  await startRun(page);
  await continueRun(page);
  finishRun(page, "bass");
  await waitFor(() => page.$("status-banner").textContent === "Done");
  assert.equal(page.$("feedback").hidden, false);
  page.$("btn-thumb-up").click();
  page.$("btn-thumb-down").click();
  assert.deepEqual(page.state.events.filter((e) => e.path.startsWith("feedback-")).map((e) => e.path), ["feedback-separation-useful"]);
  const text = page.$("feedback-text");
  text.value = "Guitar can still be heard in the bass stem";
  text.dispatchEvent(new page.window.Event("input"));
  page.$("btn-feedback-github").click();
  const url = new URL(page.state.opened[0]);
  assert.equal(url.origin + url.pathname, "https://github.com/DrumScript/DrumScript-web/issues/new");
  assert.match(url.searchParams.get("body"), /Part extracted: bass/);
  assert.match(url.searchParams.get("body"), /Guitar can still be heard/);
  assert.doesNotMatch(page.state.opened[0], /My(%20|\+| )Song/);
});

test("choosing a new file hides the previous feedback box", async () => {
  const page = await openPage();
  chooseFile(page);
  await startRun(page);
  await continueRun(page);
  finishRun(page, "drums");
  await waitFor(() => page.$("status-banner").textContent === "Done");
  chooseFile(page, { name: "Other.wav" });
  assert.equal(page.$("feedback").hidden, true);
});
