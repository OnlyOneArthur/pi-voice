/**
 * pi-voice: local speech-to-text for pi, powered by tinyasr.
 *
 * Registers `/voice [seconds]`:
 *   - records from the default microphone with auto-stop on silence (VAD-lite RMS gate),
 *   - transcribes locally with tinyasr (16 kHz mono, English by default),
 *   - puts the transcript into the editor so you can review it before sending.
 *
 * Press Enter while recording to stop early; Esc to cancel.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_RATE = 16000;
const FRAME_BYTES = 640; // 20 ms of s16le mono at 16 kHz
const BYTES_PER_SECOND = SAMPLE_RATE * 2;

const DEFAULTS = {
  lang: "en",
  maxSeconds: 30,
  silenceMs: 900,
  waitForSpeechMs: 10000,
  thresholdFloor: 0.01,
  threads: Math.max(1, Math.min(4, os.cpus().length)),
};

let busy = false;

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function cacheDir() {
  if (process.env.PI_VOICE_CACHE) return process.env.PI_VOICE_CACHE;
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(base, "pi-voice");
}

function gunzipToFile(gzPath, destPath) {
  const tmp = `${destPath}.${process.pid}.tmp`;
  const data = zlib.gunzipSync(fs.readFileSync(gzPath));
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, destPath);
}

function ensureAsset(name, gzName, envOverride) {
  const override = process.env[envOverride];
  if (override) {
    if (!fs.existsSync(override)) {
      throw new Error(`${envOverride} points to a missing file: ${override}`);
    }
    return override;
  }
  const dir = cacheDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  if (fs.existsSync(target) && fs.statSync(target).size > 0) return target;
  const bundled = path.join(PKG_ROOT, "models", gzName);
  if (!fs.existsSync(bundled)) {
    throw new Error(`bundled model file missing: ${bundled}`);
  }
  gunzipToFile(bundled, target);
  return target;
}

function ensurePaths() {
  const model = ensureAsset("en-es-it-pt.tzf", "en-es-it-pt.tzf.gz", "PI_VOICE_MODEL");
  const vad = ensureAsset("silero_vad.onnx", "silero_vad.onnx.gz", "PI_VOICE_VAD");
  const bin = process.env.PI_VOICE_BIN || path.join(PKG_ROOT, "bin", "tinyasr-cli");
  if (!fs.existsSync(bin)) {
    throw new Error(`tinyasr-cli binary not found: ${bin} (set PI_VOICE_BIN)`);
  }
  return { model, vad, bin };
}

function frameRms(buf) {
  let sum = 0;
  const n = Math.floor(buf.length / 2);
  if (n === 0) return 0;
  for (let i = 0; i < n * 2; i += 2) {
    const s = buf.readInt16LE(i) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

function recorderSpec() {
  if (process.env.PI_VOICE_RECORDER) {
    return { cmd: process.env.PI_VOICE_RECORDER, args: [] };
  }
  return {
    cmd: "arecord",
    args: ["-q", "-t", "raw", "-f", "S16_LE", "-r", String(SAMPLE_RATE), "-c", "1"],
    fallback: {
      cmd: "parecord",
      args: ["--raw", "--rate=" + SAMPLE_RATE, "--channels=1", "--format=s16le"],
    },
  };
}

/**
 * Frame-by-frame speech segmenter: adaptive noise floor, pre-roll before onset, stop on trailing silence.
 */
function createSegmentation({ maxSeconds, silenceMs, waitForSpeechMs, threshold }) {
  const preRoll = []; // recent frames before speech onset (200 ms)
  const frames = []; // captured frames, from onset onward
  let capturing = false;
  let speechHeard = false;
  let silenceFrames = 0;
  let noiseFloor = 0.002;
  let framesSeen = 0;
  let totalFrames = 0;

  const silenceFramesToStop = Math.max(1, Math.round(silenceMs / 20));
  const maxFrames = Math.max(1, Math.round((maxSeconds * SAMPLE_RATE) / 320));
  const waitFrames = Math.max(1, Math.round(waitForSpeechMs / 20));

  const onsetThreshold = () =>
    threshold > 0 ? threshold : Math.max(DEFAULTS.thresholdFloor, noiseFloor * 3);

  function updateNoiseFloor(rms) {
    if (framesSeen >= 25) return;
    noiseFloor = Math.min(Math.max(0.001, rms), Math.max(noiseFloor, 0.002));
    framesSeen++;
  }

  function beginSpeech(frame) {
    capturing = true;
    speechHeard = true;
    frames.push(...preRoll, frame);
    preRoll.length = 0;
  }

  function push(frame, onLevel) {
    const rms = frameRms(frame);
    totalFrames++;
    if (!capturing) return pushBeforeSpeech(frame, rms, onLevel);
    frames.push(frame);
    const quiet = rms < onsetThreshold() * 0.6;
    silenceFrames = quiet ? silenceFrames + 1 : 0;
    if (!quiet) onLevel?.(rms);
    const done = silenceFrames >= silenceFramesToStop || frames.length >= maxFrames;
    return done ? "ok" : "continue";
  }

  function pushBeforeSpeech(frame, rms, onLevel) {
    updateNoiseFloor(rms);
    if (rms >= onsetThreshold()) {
      beginSpeech(frame);
      onLevel?.(rms);
      return "continue";
    }
    preRoll.push(frame);
    if (preRoll.length > 10) preRoll.shift();
    return totalFrames >= waitFrames ? "no-speech" : "continue";
  }

  return {
    push,
    get speechHeard() {
      return speechHeard;
    },
    finishResult() {
      if (speechHeard && frames.length > 0) {
        return { reason: "ok", pcm: Buffer.concat(frames) };
      }
      return { reason: "no-speech", pcm: Buffer.alloc(0) };
    },
  };
}

/**
 * Capture speech from the microphone until the speaker goes quiet.
 * Returns { reason: "ok" | "no-speech" | "cancelled", pcm }.
 */
function captureSpeech({ maxSeconds, silenceMs, waitForSpeechMs, threshold, onLevel, onControl }) {
  return new Promise((resolve, reject) => {
    const spec = recorderSpec();
    const seg = createSegmentation({ maxSeconds, silenceMs, waitForSpeechMs, threshold });
    let settled = false;
    let child = null;
    let stderr = "";
    let carry = Buffer.alloc(0);
    let unsubscribe = null;

    function cleanup() {
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch {}
        unsubscribe = null;
      }
      if (child && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {}
        const c = child;
        setTimeout(() => {
          if (c && c.exitCode === null && !c.killed) {
            try {
              c.kill("SIGKILL");
            } catch {}
          }
        }, 1000).unref?.();
      }
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    }

    function handleFrame(frame) {
      const outcome = seg.push(frame, onLevel);
      if (outcome === "ok") finish(seg.finishResult());
      if (outcome === "no-speech") finish({ reason: "no-speech", pcm: Buffer.alloc(0) });
    }

    function onData(chunk) {
      if (settled) return;
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let offset = 0;
      while (buf.length - offset >= FRAME_BYTES) {
        handleFrame(buf.subarray(offset, offset + FRAME_BYTES));
        offset += FRAME_BYTES;
        if (settled) return;
      }
      carry = Buffer.from(buf.subarray(offset));
    }

    function onExit(code, signal) {
      if (settled) return;
      if (code !== 0 && !seg.speechHeard) {
        fail(
          new Error(
            `recorder exited (code ${code ?? "null"}, signal ${signal ?? "none"})` +
              (stderr ? `: ${stderr.trim()}` : ""),
          ),
        );
        return;
      }
      finish(seg.finishResult());
    }

    function launch(specToRun) {
      const c = spawn(specToRun.cmd, specToRun.args, { stdio: ["ignore", "pipe", "pipe"] });
      child = c;
      c.stdout.on("data", onData);
      c.stderr.on("data", (d) => {
        stderr = (stderr + d.toString()).slice(-2000);
      });
      c.on("error", (err) => {
        if (err.code === "ENOENT" && specToRun === spec && spec.fallback) {
          // arecord not installed: try parecord
          child = null;
          launch(spec.fallback);
          return;
        }
        fail(
          new Error(
            `could not start recorder (${specToRun.cmd}): ${err.message}` +
              (stderr ? ` — ${stderr.trim()}` : ""),
          ),
        );
      });
      c.on("exit", (code, signal) => onExit(code, signal));
    }

    function onControlKey(data) {
      if (data === "\x1b") {
        // Esc: cancel
        finish({ reason: "cancelled", pcm: Buffer.alloc(0) });
        return { consume: true };
      }
      if (data === "\r" || data === "\n") {
        // Enter: stop now and transcribe what we have
        finish(seg.finishResult());
        return { consume: true };
      }
      return undefined;
    }

    if (onControl) unsubscribe = onControl(onControlKey);
    launch(spec);
  });
}

function transcribe({ bin, model, vad, lang, threads, pcm }) {
  return new Promise((resolve, reject) => {
    const args = [
      "--model",
      model,
      "--vad",
      vad,
      "--lang",
      lang,
      "--threads",
      String(threads),
    ];
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("transcription timed out after 120s"));
    }, 120_000);

    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`could not start tinyasr-cli: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new Error(
            `tinyasr-cli exited with ${code}: ${Buffer.concat(err).toString().trim()}`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(out).toString().trim());
    });
    child.stdin.on("error", () => {});
    child.stdin.end(pcm);
  });
}

function clampSeconds(value, fallback) {
  return Number.isFinite(value) ? Math.min(120, Math.max(1, value)) : fallback;
}

function applyArgToken(cfg, tokens, index) {
  const tok = tokens[index];
  if (tok === "-h" || tok === "--help" || tok === "help") {
    cfg.help = true;
  } else if (/^\d+(\.\d+)?$/.test(tok)) {
    cfg.maxSeconds = clampSeconds(Number(tok), cfg.maxSeconds);
  } else if (tok.startsWith("--lang=")) {
    cfg.lang = tok.slice("--lang=".length);
  } else if (tok === "--lang") {
    cfg.lang = tokens[index + 1] ?? cfg.lang;
    return { next: index + 1 };
  } else if (tok.startsWith("--max=")) {
    cfg.maxSeconds = clampSeconds(Number(tok.slice("--max=".length)), cfg.maxSeconds);
  } else {
    return { error: `unknown argument: ${tok}` };
  }
  return {};
}

function parseArgs(rawArgs) {
  const cfg = {
    lang: process.env.PI_VOICE_LANG || DEFAULTS.lang,
    maxSeconds: envNumber("PI_VOICE_MAX_SECONDS", DEFAULTS.maxSeconds),
    silenceMs: envNumber("PI_VOICE_SILENCE_MS", DEFAULTS.silenceMs),
    waitForSpeechMs: envNumber("PI_VOICE_WAIT_MS", DEFAULTS.waitForSpeechMs),
    threshold: envNumber("PI_VOICE_THRESHOLD", 0),
    threads: envNumber("PI_VOICE_THREADS", DEFAULTS.threads),
    help: false,
  };
  const tokens = String(rawArgs || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const result = applyArgToken(cfg, tokens, i);
    if (result.error) return result;
    if (result.next !== undefined) i = result.next;
  }
  return cfg;
}

const HELP = [
  "/voice — record from the microphone and transcribe locally with tinyasr",
  "",
  "Usage: /voice [seconds] [--lang en] [--max 30]",
  "  seconds     maximum recording length in seconds (default 30); silence ends recording sooner",
  "  --lang CODE recognition language (default en; model also has es, it, pt)",
  "",
  "Shortcut: Alt+V starts /voice with defaults.",
  "While recording: Enter finishes now, Esc cancels.",
  "Env: PI_VOICE_LANG, PI_VOICE_MAX_SECONDS, PI_VOICE_SILENCE_MS, PI_VOICE_THRESHOLD,",
  "     PI_VOICE_THREADS, PI_VOICE_MODEL, PI_VOICE_VAD, PI_VOICE_BIN, PI_VOICE_RECORDER, PI_VOICE_CACHE,",
  "     PI_VOICE_SHORTCUT",
].join("\n");

async function runVoice(args, ctx) {
  if (busy) {
    ctx.ui.notify("voice: already recording or transcribing", "warning");
    return;
  }
  if (!ctx.hasUI) {
    ctx.ui.notify("voice: /voice requires interactive mode", "error");
    return;
  }
  const cfg = parseArgs(args);
  if (cfg.help) {
    ctx.ui.notify(HELP, "info");
    return;
  }
  if (cfg.error) {
    ctx.ui.notify(`voice: ${cfg.error} (try /voice --help)`, "error");
    return;
  }

  busy = true;
  try {
    ctx.ui.setStatus("voice", "preparing tinyasr model…");
    const paths = ensurePaths();

    ctx.ui.setStatus("voice", "listening… speak now");
    const recording = await captureSpeech({
      maxSeconds: cfg.maxSeconds,
      silenceMs: cfg.silenceMs,
      waitForSpeechMs: cfg.waitForSpeechMs,
      threshold: cfg.threshold,
      onControl: ctx.ui.onTerminalInput
        ? (handler) => ctx.ui.onTerminalInput(handler)
        : undefined,
    });

    if (recording.reason === "cancelled") {
      ctx.ui.notify("voice: cancelled", "info");
      return;
    }
    if (recording.reason === "no-speech") {
      ctx.ui.notify("voice: no speech detected", "warning");
      return;
    }

    const seconds = recording.pcm.length / BYTES_PER_SECOND;
    ctx.ui.setStatus("voice", `transcribing ${seconds.toFixed(1)}s…`);
    const text = await transcribe({
      bin: paths.bin,
      model: paths.model,
      vad: paths.vad,
      lang: cfg.lang,
      threads: Math.round(cfg.threads),
      pcm: recording.pcm,
    });

    if (!text) {
      ctx.ui.notify("voice: transcript was empty", "warning");
      return;
    }

    const existing = ctx.ui.getEditorText?.() ?? "";
    const next = existing.trim().length > 0 ? `${existing.replace(/\s+$/, "")} ${text}` : text;
    ctx.ui.setEditorText?.(next);
    ctx.ui.notify(`voice: transcribed ${seconds.toFixed(1)}s`, "success");
  } catch (err) {
    ctx.ui.notify(`voice: ${err?.message ?? err}`, "error");
  } finally {
    ctx.ui.setStatus("voice", undefined);
    busy = false;
  }
}

const DEFAULT_SHORTCUT = "alt+v";

export default function (pi) {
  pi.registerCommand("voice", {
    description: "Record speech and insert the tinyasr transcript into the editor",
    handler: runVoice,
  });

  const shortcut = process.env.PI_VOICE_SHORTCUT ?? DEFAULT_SHORTCUT;
  if (shortcut && shortcut !== "none") {
    pi.registerShortcut(shortcut, {
      description: "Voice input (/voice)",
      handler: async (ctx) => runVoice("", ctx),
    });
  }
}
