# DrumScript-web

<!--date_added:tues-10-nov-2026-->
<!--date_updated: tues-22-dec-2026-->

*In development*
>
Free browser-based drum transcription and tempo detection. Powered by the [DrumScript](https://pypi.org/project/drumscript/) Python package running in-browser via [Pyodide](https://pyodide.org/).

---

## Contents

- [Features](#features)
- [Project structure](#project-structure)
- [How it works](#how-it-works)
  - [Tempo Detection and Transcribe](#tempo-detection-and-transcribe-indexhtml)
  - [Extract Drums or Bass](#extract-drums-or-bass-separatehtml)
- [Development](#development)
  - [Background pattern](#background-pattern)
  - [Visit counting](#visit-counting)
  - [Browser support](#browser-support)
  - [Tests](#tests)
- [Deployment](#deployment)
- [Contributing](#contributing)
- [Issues](#issues)
- [Credits](#credits)
- [Licence](#licence)

---

## Features

- **Tempo Detection** -- estimate BPM from a drum audio file
- **Transcribe** -- generate PDF sheet music, JSON, and MIDI from an isolated drum stem (4/4 and 3/4)
- **Extract Drums or Bass** -- extract a drum stem or a bass stem, and a backing track with that part removed, from a full mix, as WAV or MP3
- Light and dark mode (the choice is shared across both pages)
- The DrumScript version in use is shown in the footer
- About and FAQ pages, linked from the footer of every page
- Memory from each run is released afterwards, and when the page is closed
- Files longer than 20 minutes are refused, and heavy runs ask for confirmation first
- Nothing heavy loads until it is needed: Python loads when a file is chosen, the separation engine when Separate is pressed
- A memory notice (up to 5 GB, may use swap) is shown before the first run on each page
- Python is closed after 10 minutes without use, to free memory
- A "For developers" page (`developer.html`) explains which code runs when, the messages between pages and workers, memory use and every third-party library
- Visits and actions are counted with [GoatCounter](https://gc.zgo.at/count.js), without cookies or audio data
- An "in development" note on every page
- The DrumScript version that Python installed from PyPI is shown on the main page, so the site visibly runs the current release
- A feedback box under each result: Yes or No (one anonymous count) and an optional comment sent only if the user chooses GitHub or email. Transcription feedback goes to DrumScript; separation feedback goes to DrumScript-web

---

## Project structure

```zsh
./DrumScript-web
├── .github
├── .gitignore
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
├── LICENSE
├── README.md
├── SECURITY.md
├── about.html
├── developer.html
├── assets
├── faq.html
├── index.html
├── js
│   ├── audio-io.js
│   ├── feature-detect.js
│   ├── main.js
│   ├── pyodide-worker.js
│   ├── separate-worker.js
│   ├── separate.js
│   └── version.js
├── package-lock.json
├── package.json
├── separate.html
├── styles.css
├── tests
└── tree.txt
```


---

## How it works

### Tempo Detection and Transcribe (`index.html`)

1. You upload a WAV or MP3 drum stem in your browser.
2. Pyodide (Python compiled to WebAssembly) loads the real `drumscript` package from PyPI at runtime. This starts when you choose a file, not when the page opens.
3. All processing happens locally -- nothing is uploaded to a server.
4. After each run, the Python variables and output files from that run are removed and the garbage collector runs. Before the first run, a notice says that a run can use up to 5 GB of memory. Python is closed after 10 minutes without use and restarts when a button is pressed.

DrumScript is deterministic and uses no machine learning: the same drum audio always gives the same result.

### Extract Drums or Bass (`separate.html`)

1. You upload a full track (WAV or MP3) and choose drums or bass. The separation engine starts only when you press Separate.
2. The page shows a memory notice before the first run, and checks the file and device: files over 500 MB or 20 minutes are refused; files over 10 minutes, devices reporting 4 GB of memory or less, phones and tablets, and the first model download each need confirmation.
3. The Demucs v4 model (about 180 MB) downloads on first use and is cached by the browser after that. A "Remove downloaded model" button deletes it.
4. The model runs locally with ONNX Runtime Web, using WebGPU if available, otherwise WebAssembly. A Cancel button stops the run and frees its memory.
5. You download the chosen stem and the backing track (the other three stems mixed) as WAV (16-bit) or MP3 (320 kbps).

Separation uses a pre-trained machine learning model. It is an optional step that runs only on this page, separate from DrumScript's transcription.

Notes:

- With WebGPU, separation takes roughly as long as the track. Without it, it can take several times longer.
- It uses a lot of memory, so other apps may slow down while it runs.
- If the outputs would clip, both are turned down by the same amount; the results show by how much.
- The worker is terminated after each run, which frees the model and its memory.

---


## Development

No build step. Serve the folder with a local HTTP server (needed for the Web Workers to load):

```bash
python3 -m http.server 3000
# then open http://localhost:3000
```

The browser may keep old copies of changed files. Use a hard refresh (Cmd+Shift+R).

---


### Background pattern

Set in `styles.css` and the SVG files in `assets/`:

- **Size** -- `--pattern-size` in `:root`
- **Tiling** -- the `background` line in `body::before`
- **Strength** -- `--pattern-opacity` (one per theme)
- **Icon colour** -- the `fill` value in `assets/pattern_dark.svg` and `assets/pattern_light.svg`
- **Plain centre area** -- `--pattern-mask` in `:root`

---

### Visit counting

Each page loads GoatCounter's `count.js` from `https://drumscript-web.goatcounter.com/count`. `js/main.js` and `js/separate.js` record these events with `goatcounter.count()`: `tempo-complete`, `tempo-error`, `transcribe-complete`, `transcribe-error`, `download-pdf`, `download-json`, `download-mid`, `separation-complete`, `separation-error`, `separation-cancelled`, `model-removed`, `feedback-transcription-useful`, `feedback-transcription-not-useful`, `feedback-separation-useful`, `feedback-separation-not-useful`, `download-drums-wav`, `download-bass-wav`, `download-backing-no-drums-wav`, `download-backing-no-bass-wav` and the MP3 equivalents. No audio, file names or results are sent. Visits from `localhost` are not counted.

---

### Browser support

Recent desktop versions of Chrome, Edge, Firefox and Safari. See the "Browsers and devices" section of `faq.html` for details.

---

### Tests

The unit tests use Node.js 20 or later and the built-in Node test runner, with jsdom to simulate the browser. `package.json` is used only for the tests; the site itself has no build step.

```bash
npm ci
npm test
```

Pyodide, ONNX Runtime, the Demucs model and all network requests are replaced with test stand-ins, so the tests download nothing and do not run the model. Two tests run the memory clean-up Python code with `python3` against a temporary folder; they are skipped if Python 3 is not installed. The tests run on every pull request and every push to `main` (`.github/workflows/tests.yml`). See [CONTRIBUTING.md](CONTRIBUTING.md#running-the-tests) for what each test file covers.

---

## Deployment

Pushes to `main` auto-deploy to GitHub Pages via the workflow in `.github/workflows/deploy.yml`.

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), including the AI policy, how to run the site and the tests locally, and the project conventions. Pull requests use the template in `.github/PULL_REQUEST_TEMPLATE.md`. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security vulnerability, see [SECURITY.md](SECURITY.md).

---

## Issues

Report bugs or requests on [GitHub Issues](https://github.com/DrumScript/DrumScript-web/issues/new/choose). If a transcription is wrong (missed hits, wrong drums, wrong tempo), please use the DrumScript [Submit results](https://github.com/DrumScript/DrumScript/issues/new?template=submit_results.yml) form, because transcription is done by the DrumScript package.

---

## Credits

- [Pyodide](https://pyodide.org/) -- Python in the browser
- [Demucs v4](https://github.com/adefossez/demucs) (Hybrid Transformer Demucs) by Simon Rouard, Francisco Massa and Alexandre Défossez (Meta AI), MIT licence
- [demucs-web](https://github.com/timcsy/demucs-web) by timcsy, MIT licence, with its ONNX model on [Hugging Face](https://huggingface.co/timcsy/demucs-web-onnx)
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) by Microsoft, MIT licence
- [wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) by arseneyr, MIT licence, using the [LAME](https://lame.sourceforge.io/) MP3 encoder (LGPL)
- GitHub icons from [Octicons](https://github.com/primer/octicons), MIT licence

---

## Licence

Apache-2.0 -- see [LICENSE](LICENSE).

---