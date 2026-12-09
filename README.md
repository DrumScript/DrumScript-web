# DrumScript Web

<!--date_added:tues-10-nov-2026-->
<!--date_updated: weds-09-dec-2026-->

*In development*
>
Free browser-based drum transcription and tempo detection.
Powered by the [DrumScript](https://pypi.org/project/drumscript/)
Python package running in-browser via
[Pyodide](https://pyodide.org/).

## Features (v1)

- **Tempo Detection** -- estimate BPM from a drum audio file
- **Transcribe** -- generate PDF sheet music, JSON, and MIDI
  from an isolated drum stem (4/4 and 3/4)
- **Separate Drums** -- extract a drum stem and a backing track
  (drums removed) from a full mix, as WAV or MP3
- Light and dark mode (the choice is shared across both pages)
- The DrumScript version in use is shown in the footer

## How it works

### Tempo Detection and Transcribe (`index.html`)

1. You upload a WAV or MP3 drum stem in your browser.
2. Pyodide (Python compiled to WebAssembly) loads the real
   `drumscript` package from PyPI at runtime.
3. All processing happens locally -- nothing is uploaded to
   a server.

DrumScript is deterministic and uses no machine learning:
the same drum audio always gives the same result.

### Separate Drums (`separate.html`)

1. You upload a full track (WAV or MP3).
2. The Demucs v4 model (about 180 MB) downloads on first use
   and is cached by the browser after that.
3. The model runs locally with ONNX Runtime Web, using WebGPU
   if available, otherwise WebAssembly.
4. You download the drum stem and the backing track as WAV
   (16-bit) or MP3 (320 kbps).

Separation uses a pre-trained machine learning model. It is an
optional step that runs only on this page, separate from
DrumScript's transcription.

Notes:

- With WebGPU, separation takes roughly as long as the track.
  Without it, it can take several times longer.
- It uses a lot of memory, so other apps may slow down while
  it runs.
- If the outputs would clip, both are turned down by the same
  amount; the results show by how much.

## Project structure

```text
index.html              Tempo Detection and Transcribe page
separate.html           Separate Drums page
styles.css              Shared styles (themes, background, layout)
js/main.js              Main page logic
js/pyodide-worker.js    Runs DrumScript in Pyodide (Web Worker)
js/audio-io.js          Audio decoding helpers
js/feature-detect.js    Browser capability checks
js/separate.js          Separate Drums page logic
js/separate-worker.js   Runs Demucs and encodes WAV/MP3 (Web Worker)
js/version.js           Shows the DrumScript version from PyPI
assets/                 Logos and background patterns
```

## Development

No build step. Serve the folder with a local HTTP server
(needed for the Web Workers to load):

```bash
python3 -m http.server 3000
# then open http://localhost:3000
```

The browser may keep old copies of changed files. Use a hard
refresh (Cmd+Shift+R), or tick **Disable cache** in the
DevTools Network tab.

### Background pattern

Set in `styles.css` and the SVG files in `assets/`:

- **Size** -- `--pattern-size` in `:root`
- **Tiling** -- the `background` line in `body::before`
- **Strength** -- `--pattern-opacity` (one per theme)
- **Icon colour** -- the `fill` value in
  `assets/pattern_dark.svg` and `assets/pattern_light.svg`
- **Plain centre area** -- `--pattern-mask` in `:root`

## Deployment

Pushes to `main` auto-deploy to GitHub Pages via the
workflow in `.github/workflows/deploy.yml`.

## Issues

Report bugs or requests on
[GitHub Issues](https://github.com/DrumScript/DrumScript-web/issues).

## Credits

- [Pyodide](https://pyodide.org/) -- Python in the browser
- [Demucs v4](https://github.com/adefossez/demucs) (Hybrid
  Transformer Demucs) by Simon Rouard, Francisco Massa and
  Alexandre Défossez (Meta AI), MIT licence
- [demucs-web](https://github.com/timcsy/demucs-web) by timcsy,
  MIT licence, with its ONNX model on
  [Hugging Face](https://huggingface.co/timcsy/demucs-web-onnx)
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime)
  by Microsoft, MIT licence
- [wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders)
  by arseneyr, MIT licence, using the
  [LAME](https://lame.sourceforge.io/) MP3 encoder (LGPL)
- GitHub icons from [Octicons](https://github.com/primer/octicons),
  MIT licence

## Licence

Apache-2.0 -- see [LICENSE](LICENSE).
