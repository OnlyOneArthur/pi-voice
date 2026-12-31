# Changelog

## [0.1.2]

- Add `repository`, `homepage`, and `bugs` metadata pointing at the GitHub repo.

## [0.1.1]

- Added `Alt+V` shortcut to start `/voice` with defaults (override with `PI_VOICE_SHORTCUT`, `none` disables).
- Refactored capture/argument parsing; docs lint fixes.

## [0.1.0]

- Initial release: `/voice` command records from the microphone with silence auto-stop, transcribes locally with tinyasr (`en-es-it-pt` model bundled), and inserts the text into the pi editor.
