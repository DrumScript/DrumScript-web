// =============================================================
// version.js : show the DrumScript version in the footer.
//
// The page installs the latest drumscript release from PyPI, so the
// latest PyPI version is shown first. On index.html, main.js then
// replaces it with the version Pyodide actually installed, once the
// worker reports it.
// =============================================================
"use strict";

(function () {
  var el = document.getElementById("ds-version");
  if (!el) return;

  var PYPI_URL = "https://pypi.org/pypi/drumscript/json";

  fetch(PYPI_URL)
    .then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    })
    .then(function (data) {
      // Do not overwrite a version already set from the worker.
      if (el.dataset.source === "installed") return;
      el.textContent = "v" + data.info.version;
      el.dataset.source = "pypi";
    })
    .catch(function (err) {
      console.warn("[version] could not read version from PyPI", err);
    });
})();
