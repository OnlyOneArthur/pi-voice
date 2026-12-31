//! tinyasr-cli: read raw 16 kHz mono s16le PCM from stdin (or a file), print the transcription.
//!
//! Usage:
//!   tinyasr-cli --model en-es-it-pt.tzf --vad silero_vad.onnx [--lang en] [--beam 4]
//!               [--threads N] [--pcm FILE] [--json]
//!
//! Input is raw little-endian signed 16-bit mono PCM at 16000 Hz. Output is plain text by default,
//! or a JSON object `{ "lang": ..., "text": ..., "words": [{ "text", "start", "end" }] }` with `--json`.

use std::io::{Read, Write};
use std::process::ExitCode;

struct Args {
    model: String,
    vad: String,
    lang: String,
    beam: usize,
    threads: usize,
    pcm: Option<String>,
    json: bool,
}

fn usage() -> ! {
    eprintln!(
        "usage: tinyasr-cli --model PATH --vad PATH [--lang CODE] [--beam N] [--threads N] [--pcm FILE] [--json]"
    );
    std::process::exit(2);
}

fn parse_args() -> Result<Args, String> {
    let mut model = None;
    let mut vad = None;
    let mut lang = String::from("en");
    let mut beam = tinyasr::DEFAULT_BEAM;
    let mut threads = 1usize;
    let mut pcm = None;
    let mut json = false;

    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        let mut take = |name: &str| -> Result<String, String> {
            it.next().ok_or_else(|| format!("missing value for {name}"))
        };
        match a.as_str() {
            "--model" => model = Some(take("--model")?),
            "--vad" => vad = Some(take("--vad")?),
            "--lang" => lang = take("--lang")?,
            "--beam" => {
                beam = take("--beam")?.parse().map_err(|_| "invalid --beam".to_string())?
            }
            "--threads" => {
                threads = take("--threads")?.parse().map_err(|_| "invalid --threads".to_string())?
            }
            "--pcm" => pcm = Some(take("--pcm")?),
            "--json" => json = true,
            "-h" | "--help" => usage(),
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    Ok(Args {
        model: model.ok_or("missing --model")?,
        vad: vad.ok_or("missing --vad")?,
        lang,
        beam,
        threads,
        pcm,
        json,
    })
}

fn s16le_to_f32(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
        .collect()
}

fn join_words(words: &[tinyasr::Word]) -> String {
    let mut out = String::new();
    for w in words {
        if !w.join && !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&w.text);
    }
    out
}

fn json_escape(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o
}

fn run() -> Result<(), String> {
    let args = parse_args()?;

    let mut models = tinyasr::Models::load_file(&args.model, &args.vad)
        .map_err(|e| format!("failed to load models: {e}"))?;
    if args.threads > 1 {
        models.set_threads(args.threads);
    }

    let mut raw = Vec::new();
    match &args.pcm {
        Some(p) => {
            raw = std::fs::read(p).map_err(|e| format!("cannot read {p}: {e}"))?;
        }
        None => {
            std::io::stdin()
                .read_to_end(&mut raw)
                .map_err(|e| format!("cannot read stdin: {e}"))?;
        }
    }
    if raw.len() < 2 {
        return Err("no PCM audio received".to_string());
    }
    let pcm = s16le_to_f32(&raw);

    let mut tr = tinyasr::Transcription::new(&models, &args.lang, args.beam)?;
    for chunk in pcm.chunks(16_000) {
        tr.push(chunk);
    }
    tr.finish();

    let mut words: Vec<tinyasr::Word> = Vec::new();
    for piece in tr.by_ref() {
        words.extend(piece);
    }
    let text = join_words(&words);

    let mut stdout = std::io::stdout().lock();
    if args.json {
        let mut o = String::from("{\"lang\":\"");
        o.push_str(&json_escape(tr.lang()));
        o.push_str("\",\"text\":\"");
        o.push_str(&json_escape(&text));
        o.push_str("\",\"words\":[");
        for (i, w) in words.iter().enumerate() {
            if i > 0 {
                o.push(',');
            }
            o.push_str("{\"text\":\"");
            o.push_str(&json_escape(&w.text));
            o.push_str(&format!(
                "\",\"start\":{:.2},\"end\":{:.2},\"join\":{}}}",
                w.start, w.end, w.join
            ));
        }
        o.push_str("]}");
        writeln!(stdout, "{o}").map_err(|e| e.to_string())?;
    } else {
        writeln!(stdout, "{text}").map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("tinyasr-cli: {e}");
            ExitCode::FAILURE
        }
    }
}
