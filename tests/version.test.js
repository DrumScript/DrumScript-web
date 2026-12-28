"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, waitFor } = require("./helpers");

function pageWithFetch(fetchImpl) {
  const page = loadPage("about.html", {
    beforeScripts(window) {
      window.fetch = fetchImpl;
      window.console = { ...console, warn() {} };
    },
  });
  return page;
}

test("version.js shows the latest DrumScript version from PyPI", async () => {
  const requested = [];
  const page = pageWithFetch(async (url) => {
    requested.push(url);
    return { ok: true, json: async () => ({ info: { version: "0.4.0" } }) };
  });
  page.runScript("js/version.js");
  const el = page.document.getElementById("ds-version");
  await waitFor(() => el.textContent === "v0.4.0");
  assert.equal(el.dataset.source, "pypi");
  assert.deepEqual(requested, ["https://pypi.org/pypi/drumscript/json"]);
});

test("version.js does not replace a version already reported by the worker", async () => {
  let release;
  const page = pageWithFetch(() => new Promise((resolve) => {
    release = () => resolve({ ok: true, json: async () => ({ info: { version: "9.9.9" } }) });
  }));
  page.runScript("js/version.js");
  const el = page.document.getElementById("ds-version");
  el.textContent = "v0.4.0";
  el.dataset.source = "installed";
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(el.textContent, "v0.4.0");
});

test("version.js leaves the footer empty when PyPI cannot be reached", async () => {
  const page = pageWithFetch(async () => ({ ok: false, status: 503 }));
  page.runScript("js/version.js");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(page.document.getElementById("ds-version").textContent, "");
});

test("version.js also fills the in-page version on the main page", async () => {
  const page = loadPage("index.html", {
    beforeScripts(window) {
      window.fetch = async () => ({ ok: true, json: async () => ({ info: { version: "0.4.0" } }) });
    },
  });
  page.runScript("js/version.js");
  const inline = page.document.querySelector(".ds-version-inline");
  await waitFor(() => inline.textContent === "v0.4.0");
});

test("the close button hides the in-development banner for the rest of the visit", () => {
  const page = pageWithFetch(async () => ({ ok: false, status: 503 }));
  page.runScript("js/version.js");
  const banner = page.document.getElementById("dev-banner");
  assert.equal(banner.hidden, false);
  page.document.getElementById("dev-banner-close").click();
  assert.equal(banner.hidden, true);
  assert.equal(page.document.body.classList.contains("has-banner"), false);
  assert.equal(page.window.sessionStorage.getItem("ds-dev-banner-hidden"), "1");
});

test("the in-development banner stays hidden on the next page after it was closed", () => {
  const page = loadPage("faq.html", {
    beforeScripts(window) {
      window.fetch = async () => ({ ok: false, status: 503 });
      window.console = { ...console, warn() {} };
      window.sessionStorage.setItem("ds-dev-banner-hidden", "1");
    },
  });
  page.runScript("js/version.js");
  assert.equal(page.document.getElementById("dev-banner").hidden, true);
});
