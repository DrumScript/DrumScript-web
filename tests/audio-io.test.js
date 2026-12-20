"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage } = require("./helpers");

function loadAudioIo() {
  const page = loadPage("index.html");
  page.runScript("js/audio-io.js");
  return page.window;
}

async function wavBytes(window, samples, sr) {
  const blob = window.encodeWav(new window.Float32Array(samples), sr);
  const buffer = await new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  return new DataView(buffer);
}

function text(view, start, length) {
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(view.getUint8(start + i));
  return out;
}

test("encodeWav writes a valid 16-bit mono PCM header", async () => {
  const window = loadAudioIo();
  const view = await wavBytes(window, [0, 0.5, -0.5, 0], 44100);
  assert.equal(text(view, 0, 4), "RIFF");
  assert.equal(text(view, 8, 4), "WAVE");
  assert.equal(text(view, 12, 4), "fmt ");
  assert.equal(view.getUint16(20, true), 1);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 44100);
  assert.equal(view.getUint32(28, true), 88200);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(text(view, 36, 4), "data");
  assert.equal(view.getUint32(40, true), 8);
  assert.equal(view.getUint32(4, true), 36 + 8);
  assert.equal(view.byteLength, 44 + 8);
});

test("encodeWav converts samples to 16-bit integers", async () => {
  const window = loadAudioIo();
  const view = await wavBytes(window, [0, 0.5, -0.5, 1], 22050);
  assert.equal(view.getInt16(44, true), 0);
  assert.equal(view.getInt16(46, true), Math.trunc(0.5 * 0x7fff));
  assert.equal(view.getInt16(48, true), Math.trunc(-0.5 * 0x7fff));
  assert.equal(view.getInt16(50, true), 0x7fff);
});

test("encodeWav clips samples outside -1 to 1", async () => {
  const window = loadAudioIo();
  const view = await wavBytes(window, [2, -3], 44100);
  assert.equal(view.getInt16(44, true), 0x7fff);
  assert.equal(view.getInt16(46, true), -0x7fff);
});
