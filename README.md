# @modularmachinery/pi-voice

Local, offline speech-to-text for [pi](https://github.com/earendil-works/pi-coding-agent), powered by [tinyasr](https://github.com/dkaraush/tinyasr).

`/voice` records from the default microphone, stops when you go quiet, transcribes on-device with tinyasr, and drops the transcript into the editor for you to review before sending.

## Install

```bash
pi install npm:@modularmachinery/pi-voice
```

Or try it without installing:

```bash
pi -e npm:@modularmachinery/pi-voice
```

Requires Linux x64 and a working microphone (`arecord` from alsa-utils, or `parecord` from pulseaudio). The package bundles the prebuilt `tinyasr-cli` (Rust), the English/multilingual `en-es-it-pt` model (~37 MiB uncompressed), and Silero VAD.

## Usage

```text
/voice                 record, auto-stop on silence, insert transcript
/voice 15              allow up to 15 seconds of speech
/voice --lang es       recognize Spanish (model also has en, it, pt)
/voice --help          show all options
```

While recording:

- **Enter** — stop now and transcribe what has been captured
- **Esc** — cancel without transcribing

You can also press **Alt+V** to start `/voice` with defaults (override with `PI_VOICE_SHORTCUT`, or set it to `none` to disable).

The transcript is appended to whatever is already in the editor (with a separating space). Edit it, then send as usual.

## Configuration (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PI_VOICE_LANG` | `en` | Recognition language (`en`, `es`, `it`, `pt` with the bundled model) |
| `PI_VOICE_MAX_SECONDS` | `30` | Maximum recording length in seconds |
| `PI_VOICE_SILENCE_MS` | `900` | Silence after speech that ends the recording |
| `PI_VOICE_WAIT_MS` | `10000` | How long to wait for speech to start |
| `PI_VOICE_THRESHOLD` | auto | Fixed RMS onset threshold (0 = adaptive) |
| `PI_VOICE_THREADS` | `min(4, cpus)` | tinyasr inference threads |
| `PI_VOICE_MODEL` | bundled `en-es-it-pt.tzf` | Path to an uncompressed `.tzf` model |
| `PI_VOICE_VAD` | bundled `silero_vad.onnx` | Path to Silero VAD ONNX |
| `PI_VOICE_BIN` | bundled `bin/tinyasr-cli` | Path to the `tinyasr-cli` binary |
| `PI_VOICE_RECORDER` | `arecord` | Executable that writes raw 16 kHz mono s16le PCM to stdout |
| `PI_VOICE_CACHE` | `~/.cache/pi-voice` | Where bundled models are decompressed on first use |
| `PI_VOICE_SHORTCUT` | `alt+v` | Shortcut that starts `/voice` (`none` disables) |

The model is decompressed once into the cache directory on first `/voice` (about 37 MiB for the recognizer).

## How it works

- `index.js` — the pi extension: registers `/voice`, captures PCM with `arecord`/`parecord`, applies a simple adaptive RMS speech gate with pre-roll, auto-stops after ~0.9 s of silence, then pipes raw PCM to the helper binary and calls `ctx.ui.setEditorText(...)`.
- `cli/` — a small Rust wrapper around the `tinyasr` crate (`Transcription`: chunked full-context decoding with VAD, punctuation, word timestamps).
- `models/` — gzipped `en-es-it-pt.tzf.gz` and `silero_vad.onnx.gz` from the tinyasr project.

Recognition is fully local: no audio leaves the machine.

## Development

```bash
# rebuild the bundled CLI (tinyasr source is vendored under cli/vendor/tinyasr)
cargo build --release --manifest-path cli/Cargo.toml
cp cli/target/release/tinyasr-cli bin/tinyasr-cli

# run tests (uses test/fixtures/jfk.raw and the bundled model)
npm test
```

## Model & licenses

- tinyasr and its model files are Apache-2.0 (see `THIRD_PARTY_NOTICES.md`).
- The package code is MIT.
