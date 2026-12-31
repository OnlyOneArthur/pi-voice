# Third-party notices

## tinyasr

This package bundles `bin/tinyasr-cli`, a small wrapper compiled against the
[tinyasr](https://github.com/dkaraush/tinyasr) Rust library by dkaraush
(Apache License 2.0). The bundled model files `models/en-es-it-pt.tzf.gz` and
`models/silero_vad.onnx.gz` come from the tinyasr project
([TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR))
and are also Apache-2.0.

tinyasr models were trained primarily on YODAS v3 (ESPnet, CC BY 3.0), a corpus
of Creative Commons-licensed YouTube audio. Voice activity detection uses
Silero VAD (MIT).

The full [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) text
is also available in the tinyasr repository (`LICENSE`).
