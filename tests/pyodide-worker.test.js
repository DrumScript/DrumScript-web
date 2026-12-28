"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { readSource, workerContext } = require("./helpers");

function fakePyodide() {
  const globals = new Map();
  const fake = {
    calls: [],
    asyncResult: undefined,
    failOn: null,
    globals: {
      set: (name, value) => globals.set(name, value),
      get: (name) => globals.get(name),
      store: globals,
    },
    loadPackage: async (names) => fake.calls.push({ kind: "loadPackage", names }),
    pyimport: () => ({}),
    installedVersion: "0.4.0",
    runPython(code) {
      fake.calls.push({ kind: "runPython", code });
      if (code.includes("importlib.metadata")) return fake.installedVersion;
      return undefined;
    },
    async runPythonAsync(code) {
      fake.calls.push({ kind: "runPythonAsync", code });
      if (fake.failOn && code.includes(fake.failOn)) throw new Error("Python error in test");
      return fake.asyncResult;
    },
  };
  return fake;
}

function startWorker() {
  const pyodide = fakePyodide();
  const imported = [];
  const context = workerContext({
    importScripts: (url) => imported.push(url),
    loadPyodide: async () => pyodide,
    console: { ...console, log() {}, warn() {} },
  });
  new vm.Script(readSource("js/pyodide-worker.js"), { filename: "js/pyodide-worker.js" }).runInContext(context);
  const send = (data) => context.self.onmessage({ data });
  return { context, pyodide, imported, send };
}

function cleanupCalls(pyodide) {
  return pyodide.calls.filter((c) => c.kind === "runPython" && c.code.includes("gc.collect()"));
}

async function initialised() {
  const worker = startWorker();
  await worker.send({ id: 0, action: "init" });
  return worker;
}

test("init loads Pyodide from the pinned CDN and reports ready", async () => {
  const worker = await initialised();
  assert.deepEqual(worker.imported, ["https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js"]);
  assert.ok(worker.context.messages.some((m) => m.message.type === "ready"));
});

test("init installs drumscript from PyPI without its dependencies", async () => {
  const worker = await initialised();
  const installs = worker.pyodide.calls.filter((c) => c.kind === "runPythonAsync" && c.code.includes("micropip.install"));
  const drumscript = installs.find((c) => c.code.includes('micropip.install("drumscript", deps=False)'));
  assert.ok(drumscript, "drumscript is installed with deps=False");
  assert.ok(installs.every((c) => c.code.includes("deps=False")), "every package is installed with deps=False");
});

test("a request before init returns an error", async () => {
  const worker = startWorker();
  await worker.send({ id: 7, action: "tempo", payload: { audioData: new Float32Array(4), sr: 44100 } });
  const reply = worker.context.messages.find((m) => m.message.id === 7);
  assert.match(reply.message.error, /not initialised/);
});

test("tempo returns the BPM and then cleans up the run's memory", async () => {
  const worker = await initialised();
  worker.pyodide.asyncResult = 128.5;
  await worker.send({ id: 1, action: "tempo", payload: { audioData: new Float32Array(4), sr: 44100 } });
  const reply = worker.context.messages.find((m) => m.message.id === 1);
  assert.equal(reply.message.result.bpm, 128.5);
  assert.equal(cleanupCalls(worker.pyodide).length, 1);
});

test("transcribe transfers the output files instead of copying them, then cleans up", async () => {
  const worker = await initialised();
  const bytes = { pdf: new Uint8Array([1, 2]), json: new Uint8Array([3]), mid: new Uint8Array([4, 5, 6]) };
  let destroyed = false;
  worker.pyodide.globals.store.set("_ds_tempo", 120);
  worker.pyodide.globals.store.set("_ds_num_onsets", 10);
  worker.pyodide.globals.store.set("_ds_num_events", 9);
  worker.pyodide.globals.store.set("_ds_files", {
    toJs: () => new Map(Object.entries(bytes)),
    destroy: () => {
      destroyed = true;
    },
  });
  await worker.send({ id: 2, action: "transcribe", payload: { audioData: new Float32Array(4), sr: 44100, timeSig: "3/4" } });
  const reply = worker.context.messages.find((m) => m.message.id === 2);
  const files = reply.message.result.files;
  assert.deepEqual(Object.keys(files).sort(), ["json", "mid", "pdf"]);
  assert.equal(files.mid.byteLength, 3);
  assert.equal(reply.transfer.length, 3);
  assert.ok(reply.transfer.includes(files.pdf));
  assert.equal(destroyed, true);
  assert.equal(worker.pyodide.globals.get("_time_sig"), "3/4");
  assert.equal(cleanupCalls(worker.pyodide).length, 1);
});

test("a failed transcription returns the error and still cleans up", async () => {
  const worker = await initialised();
  worker.pyodide.failOn = "detect_onsets";
  await worker.send({ id: 3, action: "transcribe", payload: { audioData: new Float32Array(4), sr: 44100, timeSig: "4/4" } });
  const reply = worker.context.messages.find((m) => m.message.id === 3);
  assert.match(reply.message.error, /Python error in test/);
  assert.equal(cleanupCalls(worker.pyodide).length, 1);
});

function hasPython() {
  return spawnSync("python3", ["--version"]).status === 0;
}

test("the clean-up Python code removes the run's variables and output files", { skip: !hasPython() && "python3 not found" }, async () => {
  const worker = await initialised();
  worker.pyodide.asyncResult = 100;
  await worker.send({ id: 4, action: "tempo", payload: { audioData: new Float32Array(4), sr: 44100 } });
  const cleanupCode = cleanupCalls(worker.pyodide)[0].code;

  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-output-test-"));
  fs.writeFileSync(path.join(outputDir, "transcription.pdf"), "x");
  fs.writeFileSync(path.join(outputDir, "transcription.mid"), "x");
  assert.ok(cleanupCode.includes('"/tmp/ds_output"'));
  const safeCode = cleanupCode.split('"/tmp/ds_output"').join(JSON.stringify(outputDir));

  const script = [
    "y = [0.0] * 1000",
    "onsets = [1, 2, 3]",
    "_audio_data = object()",
    "_ds_files = {'pdf': b'x'}",
    "keep_me = 'still here'",
    "import textwrap",
    `exec(textwrap.dedent(${JSON.stringify(safeCode)}))`,
    "names = ['y', 'onsets', '_audio_data', '_ds_files', '_ds_name', '_ds_file', '_ds_output_dir']",
    "left = [n for n in names if n in globals()]",
    "print('LEFT=' + ','.join(left))",
    "print('KEEP=' + keep_me)",
  ].join("\n");
  const run = spawnSync("python3", ["-I", "-c", script], { encoding: "utf8" });
  fs.rmSync(outputDir, { recursive: true, force: true, maxRetries: 0 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^LEFT=$/m);
  assert.match(run.stdout, /^KEEP=still here$/m);
});

test("the clean-up Python code deletes every file in the output folder", { skip: !hasPython() && "python3 not found" }, async () => {
  const worker = await initialised();
  worker.pyodide.asyncResult = 100;
  await worker.send({ id: 5, action: "tempo", payload: { audioData: new Float32Array(4), sr: 44100 } });
  const cleanupCode = cleanupCalls(worker.pyodide)[0].code;
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-output-test-"));
  for (const name of ["transcription.pdf", "transcription.json", "transcription.mid"]) {
    fs.writeFileSync(path.join(outputDir, name), "x");
  }
  const safeCode = cleanupCode.split('"/tmp/ds_output"').join(JSON.stringify(outputDir));
  const run = spawnSync("python3", ["-I", "-c", `import textwrap\nexec(textwrap.dedent(${JSON.stringify(safeCode)}))`], { encoding: "utf8" });
  const remaining = fs.readdirSync(outputDir);
  fs.rmdirSync(outputDir);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(remaining, []);
});

test("ready reports the DrumScript version that micropip installed", async () => {
  const worker = await initialised();
  const ready = worker.context.messages.find((m) => m.message.type === "ready");
  assert.equal(ready.message.drumscriptVersion, "0.4.0");
  assert.ok(worker.pyodide.calls.some((c) => c.kind === "runPython" && c.code.includes('version("drumscript")')));
});
