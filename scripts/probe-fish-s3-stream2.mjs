/**
 * Check Fish Audio's December 2026 models against the live API, end to end:
 *   1. S3 Pro voice (TTS websocket): time to first audio, total time.
 *   2. Transcribe Stream 2 (realtime ASR websocket), fed that same audio in real time with the
 *      session config WEBEE uses: time to first draft, finalize → committed, the text.
 *   3. Transcribe 2 Pro (batch /v1/asr) on the same audio, with key terms.
 *
 *   node --env-file=.env scripts/probe-fish-s3-stream2.mjs
 *   node --env-file=.env scripts/probe-fish-s3-stream2.mjs --tts-model s3-pro --voice <reference_id>
 *   node --env-file=.env scripts/probe-fish-s3-stream2.mjs --asr-model transcribe-stream-1   (compare)
 *
 * Replay part of a real call recording instead of synthesised speech (16-bit mono WAV; the call
 * recordings are 8 kHz), e.g. the caller's answer between 58.8 s and 59.8 s:
 *   node --env-file=.env scripts/probe-fish-s3-stream2.mjs --wav call.wav --from 58.8 --to 59.8
 *   … --no-primary-speaker   (stream 2 without `results.primary_speaker`, to compare)
 *
 * Needs FISH_API_KEY. Spends a few cents at most (one short sentence each way).
 */
import { readFileSync } from "node:fs";
import { WebSocket } from "ws";
import { decode, encode } from "@msgpack/msgpack";

let SAMPLE_RATE = 16_000;
const CHUNK_MS = 40;
const DEFAULT_TEXT =
  "Hi, it's Arjun. My email is arjun dot shah at gmail dot com, and my number is 07700 900123.";

function parseArgs(argv) {
  const out = {
    ttsModel: "s3-pro-free",
    asrModel: "transcribe-stream-2",
    voice: "",
    text: DEFAULT_TEXT,
    wav: "",
    from: 0,
    to: Infinity,
    primarySpeaker: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tts-model") out.ttsModel = argv[++i];
    else if (a === "--asr-model") out.asrModel = argv[++i];
    else if (a === "--voice") out.voice = argv[++i];
    else if (a === "--text") out.text = argv[++i];
    else if (a === "--wav") out.wav = argv[++i];
    else if (a === "--from") out.from = Number(argv[++i]);
    else if (a === "--to") out.to = Number(argv[++i]);
    else if (a === "--no-primary-speaker") out.primarySpeaker = false;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const apiKey = (process.env.FISH_API_KEY ?? "").trim();
if (!apiKey) {
  console.error("FISH_API_KEY is not set (add it to .env or the environment).");
  process.exit(1);
}

function openSocket(url, model) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}`, model } });
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode} on connect`)));
  });
}

async function synthesize() {
  const started = Date.now();
  let firstAudioMs = null;
  const chunks = [];
  const ws = await openSocket("wss://api.fish.audio/v1/tts/live", args.ttsModel);
  const request = {
    text: "",
    format: "pcm",
    sample_rate: SAMPLE_RATE,
    // The free tier has no "low" mode.
    latency: /-free$/.test(args.ttsModel) ? "balanced" : "low",
    normalize: true,
  };
  if (args.voice) request.reference_id = args.voice;
  await new Promise((resolve, reject) => {
    ws.on("message", (raw) => {
      const msg = decode(raw);
      if (msg?.event === "audio" && msg.audio) {
        if (firstAudioMs === null) firstAudioMs = Date.now() - started;
        chunks.push(Buffer.from(msg.audio));
      } else if (msg?.event === "finish") {
        if (msg.reason === "error") reject(new Error(`TTS error: ${msg.message ?? "unknown"}`));
        else resolve();
        ws.close();
      }
    });
    ws.on("error", reject);
    ws.send(encode({ event: "start", request }));
    ws.send(encode({ event: "text", text: args.text }));
    ws.send(encode({ event: "stop" }));
  });
  const pcm = Buffer.concat(chunks);
  return { pcm, firstAudioMs, totalMs: Date.now() - started, seconds: pcm.byteLength / 2 / SAMPLE_RATE };
}

async function transcribeRealtime(pcm) {
  const v2 = Number(/^transcribe-stream-(\d+)$/.exec(args.asrModel)?.[1] ?? 1) >= 2;
  const ws = await openSocket("wss://api.fish.audio/v1/asr/realtime", args.asrModel);
  const result = { firstDraftMs: null, finalizeToCommitMs: null, text: "", drafts: 0, errors: [] };
  let audioStartedAt = 0;
  let finalizedAt = 0;
  const done = new Promise((resolve) => {
    const timer = setTimeout(resolve, 15_000);
    ws.on("message", (raw) => {
      const msg = decode(raw);
      if (msg?.type === "draft") {
        result.drafts++;
        if (result.firstDraftMs === null && audioStartedAt) result.firstDraftMs = Date.now() - audioStartedAt;
      } else if (msg?.type === "committed") {
        result.text = String(msg.text ?? "");
        if (finalizedAt) result.finalizeToCommitMs = Date.now() - finalizedAt;
        clearTimeout(timer);
        resolve();
      } else if (msg?.type === "error") {
        result.errors.push(`${msg.error_type ?? "error"}: ${msg.message ?? ""}`);
      }
    });
  });
  ws.send(
    encode({
      type: "config",
      audio: { format: "pcm_s16le", sample_rate: SAMPLE_RATE, channels: 1 },
      turn_detection: { mode: "manual" },
      results: {
        drafts: true,
        ignore_timestamps: true,
        diarize: false,
        ...(v2 && args.primarySpeaker ? { primary_speaker: true } : {}),
      },
      ...(v2 ? { language_hints: ["en"] } : {}),
      context: { terms: ["Arjun", "Shah"] },
    }),
  );
  // Real time, as a caller's audio would arrive.
  const bytesPerChunk = (SAMPLE_RATE * 2 * CHUNK_MS) / 1000;
  audioStartedAt = Date.now();
  for (let off = 0; off < pcm.byteLength; off += bytesPerChunk) {
    ws.send(encode({ type: "audio", data: pcm.subarray(off, off + bytesPerChunk) }));
    await new Promise((r) => setTimeout(r, CHUNK_MS));
  }
  // Half a second of silence, then end the turn the way WEBEE does (manual mode).
  ws.send(encode({ type: "audio", data: Buffer.alloc(SAMPLE_RATE) }));
  finalizedAt = Date.now();
  ws.send(encode({ type: "finalize" }));
  await done;
  ws.close();
  return result;
}

async function transcribeBatch(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.byteLength, 40);
  const form = new FormData();
  form.append("audio", new Blob([Buffer.concat([header, pcm])], { type: "audio/wav" }), "speech.wav");
  form.append("language", "en");
  form.append("ignore_timestamps", "true");
  form.append("diarize", "false");
  form.append("tag_audio_events", "false");
  for (const t of ["Arjun", "Shah"]) form.append("keyterms", t);
  const started = Date.now();
  const res = await fetch("https://api.fish.audio/v1/asr", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, model: "transcribe-2-pro" },
    body: form,
  });
  const body = await res.text();
  if (!res.ok) return { ms: Date.now() - started, error: `HTTP ${res.status}: ${body.slice(0, 200)}` };
  return { ms: Date.now() - started, text: JSON.parse(body).text };
}

/** A slice of a 16-bit mono PCM WAV, as raw PCM, with its sample rate. */
function readWavSlice(path, fromS, toS) {
  const buf = readFileSync(path);
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a WAV file");
  let off = 12;
  let rate = 0;
  let channels = 0;
  let bits = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") {
      channels = buf.readUInt16LE(off + 10);
      rate = buf.readUInt32LE(off + 12);
      bits = buf.readUInt16LE(off + 22);
    } else if (id === "data") {
      if (channels !== 1 || bits !== 16) throw new Error(`need 16-bit mono, got ${bits}-bit ${channels}ch`);
      const data = buf.subarray(off + 8, off + 8 + size);
      const start = Math.max(0, Math.floor(fromS * rate)) * 2;
      const end = Math.min(data.length, Number.isFinite(toS) ? Math.floor(toS * rate) * 2 : data.length);
      return { pcm: data.subarray(start, end), rate };
    }
    off += 8 + size + (size % 2);
  }
  throw new Error("no audio data in WAV");
}

let tts;
if (args.wav) {
  const slice = readWavSlice(args.wav, args.from, args.to);
  SAMPLE_RATE = slice.rate;
  tts = { pcm: slice.pcm, seconds: slice.pcm.byteLength / 2 / slice.rate };
  console.log(`Audio: ${args.wav} ${args.from}s–${Number.isFinite(args.to) ? args.to + "s" : "end"} (${tts.seconds.toFixed(1)} s at ${slice.rate} Hz)\n`);
} else {
  console.log(`Text: "${args.text}"\n`);
  tts = await synthesize();
  console.log(`1. TTS ${args.ttsModel}${args.voice ? ` voice=${args.voice}` : ""}`);
  console.log(`   first audio ${tts.firstAudioMs} ms, total ${tts.totalMs} ms, ${tts.seconds.toFixed(1)} s of audio`);
}

const rt = await transcribeRealtime(tts.pcm);
console.log(`\n2. Realtime ASR ${args.asrModel}${args.primarySpeaker ? "" : " (no primary_speaker)"}`);
console.log(`   first draft ${rt.firstDraftMs ?? "none"} ms after audio began (${rt.drafts} drafts)`);
console.log(`   finalize → committed ${rt.finalizeToCommitMs ?? "no commit"} ms`);
console.log(`   text: "${rt.text}"`);
if (rt.errors.length) console.log(`   errors: ${rt.errors.join(" | ")}`);

const batch = await transcribeBatch(tts.pcm);
console.log(`\n3. Batch ASR transcribe-2-pro: ${batch.ms} ms`);
console.log(batch.error ? `   ${batch.error}` : `   text: "${batch.text}"`);
