"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "..");

function readSource(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function loadPage(htmlFile, { beforeScripts } = {}) {
  const html = readSource(htmlFile).replace(/<script\b[\s\S]*?<\/script>/gi, "");
  const dom = new JSDOM(html, { url: "http://localhost/" + htmlFile, runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const context = dom.getInternalVMContext();
  if (beforeScripts) beforeScripts(window);
  return {
    dom,
    window,
    document: window.document,
    context,
    runScript(relPath) {
      new vm.Script(readSource(relPath), { filename: relPath }).runInContext(context);
    },
    async runModule(relPath, fakeImports = {}) {
      return runModule(relPath, context, fakeImports);
    },
  };
}

function syntheticModule(exportsObject, context) {
  const names = Object.keys(exportsObject);
  const mod = new vm.SyntheticModule(names, function () {
    for (const name of names) this.setExport(name, exportsObject[name]);
  }, { context });
  return mod;
}

async function runModule(relPath, context, fakeImports = {}) {
  const importModuleDynamically = async (specifier) => {
    if (!(specifier in fakeImports)) throw new Error("Unexpected import in test: " + specifier);
    const mod = syntheticModule(fakeImports[specifier], context);
    await mod.link(() => {});
    await mod.evaluate();
    return mod;
  };
  const mod = new vm.SourceTextModule(readSource(relPath), { identifier: relPath, context, importModuleDynamically });
  await mod.link(() => {
    throw new Error("Static imports are not expected in " + relPath);
  });
  await mod.evaluate();
  return mod;
}

function workerContext(extra = {}) {
  const sandbox = {
    console,
    performance,
    Blob,
    Response,
    Uint8Array,
    Float32Array,
    ArrayBuffer,
    DataView,
    Math,
    JSON,
    Promise,
    setTimeout,
    clearTimeout,
    navigator: { hardwareConcurrency: 4 },
    crossOriginIsolated: false,
    messages: [],
    ...extra,
  };
  sandbox.self = sandbox;
  sandbox.postMessage = (message, transfer) => sandbox.messages.push({ message, transfer });
  return vm.createContext(sandbox);
}

function waitFor(check, { timeout = 2000, interval = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      let value;
      try {
        value = check();
      } catch (err) {
        value = undefined;
      }
      if (value) return resolve(value);
      if (Date.now() - start > timeout) return reject(new Error("waitFor timed out"));
      setTimeout(tick, interval);
    };
    tick();
  });
}

module.exports = { ROOT, readSource, loadPage, runModule, workerContext, waitFor };
