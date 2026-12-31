import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import extension from "../index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "jfk.raw");

function makeCtx() {
  const state = {
    editor: "",
    notifications: [],
    statuses: [],
  };
  const ctx = {
    hasUI: true,
    ui: {
      notify(message, level) {
        state.notifications.push({ message, level });
      },
      setStatus(key, text) {
        state.statuses.push({ key, text });
      },
      getEditorText() {
        return state.editor;
      },
      setEditorText(text) {
        state.editor = text;
      },
    },
  };
  return { ctx, state };
}

function loadHandler() {
  let command;
  let shortcut;
  const pi = {
    registerCommand(name, options) {
      assert.equal(name, "voice");
      command = options;
    },
    registerShortcut(key, options) {
      shortcut = { key, options };
    },
  };
  extension(pi);
  assert.ok(command, "extension must register the /voice command");
  assert.equal(typeof command.handler, "function");
  return { command, shortcut };
}

function makeFakeRecorder(tmp, scriptBody) {
  const p = path.join(tmp, "fake-recorder.sh");
  fs.writeFileSync(p, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return p;
}

test("/voice records speech, transcribes it, and fills the editor", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-voice-test-"));
  process.env.PI_VOICE_CACHE = path.join(tmp, "cache");
  process.env.PI_VOICE_RECORDER = makeFakeRecorder(tmp, `cat "${fixture}"`);
  delete process.env.PI_VOICE_MODEL;
  delete process.env.PI_VOICE_VAD;
  delete process.env.PI_VOICE_BIN;
  delete process.env.PI_VOICE_LANG;

  const { command } = loadHandler();
  const { ctx, state } = makeCtx();
  await command.handler("12", ctx);

  assert.match(
    state.editor,
    /ask not what your country can do for you/i,
    `unexpected transcript: ${JSON.stringify(state.editor)}; notifications: ${JSON.stringify(state.notifications)}`,
  );
  assert.ok(
    state.notifications.some((n) => n.level === "success"),
    "expected a success notification",
  );
  assert.equal(state.statuses.at(-1)?.text, undefined, "status must be cleared");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("/voice appends to existing editor text and honors --lang", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-voice-test-"));
  process.env.PI_VOICE_CACHE = path.join(tmp, "cache");
  process.env.PI_VOICE_RECORDER = makeFakeRecorder(tmp, `cat "${fixture}"`);

  const { command } = loadHandler();
  const { ctx, state } = makeCtx();
  state.editor = "prefix:";
  await command.handler("--lang en", ctx);

  assert.ok(state.editor.startsWith("prefix: "), `editor: ${state.editor}`);
  assert.match(state.editor, /fellow Americans/i);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("/voice reports no speech on silence input", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-voice-test-"));
  process.env.PI_VOICE_CACHE = path.join(tmp, "cache");
  // 1.5 s of silence then exit
  process.env.PI_VOICE_RECORDER = makeFakeRecorder(
    tmp,
    `head -c $((16000 * 2 * 3 / 2)) /dev/zero`,
  );
  process.env.PI_VOICE_WAIT_MS = "500";

  const { command } = loadHandler();
  const { ctx, state } = makeCtx();
  await command.handler("", ctx);

  assert.equal(state.editor, "");
  assert.ok(
    state.notifications.some((n) => /no speech detected/i.test(n.message)),
    `notifications: ${JSON.stringify(state.notifications)}`,
  );
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("/voice --help prints usage without recording", async () => {
  const { command } = loadHandler();
  const { ctx, state } = makeCtx();
  await command.handler("--help", ctx);
  assert.ok(state.notifications.some((n) => /Usage: \/voice/.test(n.message)));
  assert.equal(state.editor, "");
});

test("/voice rejects unknown arguments", async () => {
  const { command } = loadHandler();
  const { ctx, state } = makeCtx();
  await command.handler("--bogus", ctx);
  assert.ok(state.notifications.some((n) => n.level === "error"));
  assert.equal(state.editor, "");
});

test("Alt+V shortcut triggers the same voice flow", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-voice-test-"));
  process.env.PI_VOICE_CACHE = path.join(tmp, "cache");
  process.env.PI_VOICE_RECORDER = makeFakeRecorder(tmp, `cat "${fixture}"`);
  delete process.env.PI_VOICE_SHORTCUT;

  const { shortcut } = loadHandler();
  assert.ok(shortcut, "extension must register a shortcut");
  assert.equal(shortcut.key, "alt+v");
  const { ctx, state } = makeCtx();
  await shortcut.options.handler(ctx);

  assert.match(state.editor, /fellow Americans/i);
  assert.ok(state.notifications.some((n) => n.level === "success"));
  fs.rmSync(tmp, { recursive: true, force: true });
});
