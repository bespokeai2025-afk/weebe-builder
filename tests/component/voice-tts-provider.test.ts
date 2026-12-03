import { afterEach, describe, expect, it } from "vitest";

import {
  alignPcm16,
  availableTtsProviders,
  batchIntoSentences,
  createTtsProvider,
  parseTtsProviderName,
} from "@/lib/voice/tts";

/** Collect an async generator into an array. */
async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

async function* fromArray<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

describe("alignPcm16", () => {
  it("passes through already-aligned chunks unchanged", async () => {
    const chunks = [Buffer.from([1, 2, 3, 4]), Buffer.from([5, 6])];
    const out = await collect(alignPcm16(fromArray(chunks)));
    expect(Buffer.concat(out)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
  });

  it("carries a split sample across chunk boundaries instead of shifting the stream", async () => {
    const chunks = [Buffer.from([1, 2, 3]), Buffer.from([4, 5, 6])];
    const out = await collect(alignPcm16(fromArray(chunks)));

    for (const buf of out) {
      expect(buf.byteLength % 2).toBe(0);
    }
    expect(Buffer.concat(out)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
  });

  it("drops a trailing incomplete sample", async () => {
    const out = await collect(alignPcm16(fromArray([Buffer.from([1, 2, 3])])));
    expect(Buffer.concat(out)).toEqual(Buffer.from([1, 2]));
  });

  it("handles a chunk that is a single orphan byte", async () => {
    const chunks = [Buffer.from([1]), Buffer.from([2]), Buffer.from([3]), Buffer.from([4])];
    const out = await collect(alignPcm16(fromArray(chunks)));
    expect(Buffer.concat(out)).toEqual(Buffer.from([1, 2, 3, 4]));
  });
});

describe("batchIntoSentences", () => {
  it("flushes on sentence-ending punctuation", async () => {
    const tokens = ["Hello", " there", ".", " How", " are", " you", "?"];
    const out = await collect(batchIntoSentences(fromArray(tokens)));
    expect(out).toEqual(["Hello there.", "How are you?"]);
  });

  it("emits a trailing fragment that never got punctuation", async () => {
    const out = await collect(batchIntoSentences(fromArray(["No", " ending"])));
    expect(out).toEqual(["No ending"]);
  });

  it("breaks on a word boundary once maxChars is exceeded so playback never stalls", async () => {
    const tokens = ["word ".repeat(10)];
    const out = await collect(batchIntoSentences(fromArray(tokens), 20));
    expect(out.length).toBeGreaterThan(1);
    for (const seg of out) {
      expect(seg).not.toMatch(/\bwor$|\bwo$|\bw$/);
    }
    expect(out.join(" ").replace(/\s+/g, " ").trim()).toBe("word ".repeat(10).trim());
  });

  it("treats newlines as a boundary", async () => {
    const out = await collect(batchIntoSentences(fromArray(["line one\n", "line two"])));
    expect(out).toEqual(["line one", "line two"]);
  });

  it("yields nothing for an empty stream", async () => {
    expect(await collect(batchIntoSentences(fromArray([])))).toEqual([]);
  });
  /**
   * The early-flush contract changed deliberately. It used to cut the first 12 characters at the
   * nearest space, which opened every turn on a fragment like "Hello there" and made the TTS fall
   * away and restart. Now a short line is spoken whole, and the early flush is for long turns —
   * where it still fires, on punctuation.
   */
  it("speaks a short line as one piece rather than cutting it mid-phrase", async () => {
    const { batchForVoiceLatency } = await import("@/lib/voice/tts/types");
    const tokens = ["Hello", " there", " friend", " how", " are", " you?"];
    const out = await collect(batchForVoiceLatency(fromArray(tokens)));
    expect(out).toEqual(["Hello there friend how are you?"]);
  });

  it("still opens a long turn early, on a boundary", async () => {
    const { batchForVoiceLatency, VOICE_LATENCY_TTS_BATCH } = await import("@/lib/voice/tts/types");
    const line =
      "Good afternoon to you, this is reception at the clinic, how may I help you today?";
    const out = await collect(batchForVoiceLatency(fromArray(line.split(/(?= )/))));
    expect(out.length).toBeGreaterThan(1);
    expect(out[0]).toMatch(/[.!?,;:]$/);
    expect(out[0].length).toBeLessThanOrEqual(VOICE_LATENCY_TTS_BATCH.firstFlushChars + 24);
    expect(out.join(" ")).toBe(line);
  });

  it("does not stall first audio when a long sentence has no commas", async () => {
    const { batchForVoiceLatency, VOICE_LATENCY_TTS_BATCH } = await import("@/lib/voice/tts/types");
    const line = "right ".repeat(30).trim();
    const out = await collect(batchForVoiceLatency(fromArray(line.split(/(?= )/))));
    expect(out.length).toBeGreaterThan(1);
    expect(out[0].length).toBeLessThanOrEqual(VOICE_LATENCY_TTS_BATCH.firstFlushChars * 2 + 24);
  });

  it("normalizes spaced punctuation from streamed tokens", async () => {
    const { normalizeSpeechText } = await import("@/lib/voice/tts/types");
    expect(normalizeSpeechText("Hi , may I have your name , please ?")).toBe(
      "Hi, may I have your name, please?",
    );
  });
});

describe("Fish TTS model", () => {
  it("defaults to s3-pro-free, and asks for s2.1-pro-free by the name Fish now serves it as", async () => {
    const { FISH_TTS_DEFAULT_MODEL, resolveFishTtsModel } = await import(
      "@/lib/voice/tts/fish.provider"
    );
    expect(FISH_TTS_DEFAULT_MODEL).toBe("s3-pro-free");
    expect(resolveFishTtsModel()).toBe("s3-pro-free");
    expect(resolveFishTtsModel("s2.1-pro-free")).toBe("s3-pro-free");
    expect(resolveFishTtsModel("s3-pro")).toBe("s3-pro");
    expect(resolveFishTtsModel("s2.1-pro")).toBe("s2.1-pro");
  });

  it("never asks a free tier for the low-latency mode it does not offer", async () => {
    const { buildStartRequest, fishLatencyForModel } = await import("@/lib/voice/tts/fish.provider");
    expect(fishLatencyForModel("s3-pro-free", "low")).toBe("balanced");
    expect(fishLatencyForModel("s3-pro", "low")).toBe("low");
    expect(fishLatencyForModel("s3-pro-free", "normal")).toBe("normal");
    expect(fishLatencyForModel("s3-pro", undefined)).toBe("balanced");
    const req = { voiceId: "v", sampleRate: 16000, latency: "low" as const };
    expect(buildStartRequest(req, null, "s3-pro-free").latency).toBe("balanced");
    expect(buildStartRequest(req, null, "s3-pro").latency).toBe("low");
  });

  it("honours FISH_TTS_MODEL override", async () => {
    const prev = process.env.FISH_TTS_MODEL;
    process.env.FISH_TTS_MODEL = "s2.1-pro";
    const { resolveFishTtsModel } = await import("@/lib/voice/tts/fish.provider");
    expect(resolveFishTtsModel()).toBe("s2.1-pro");
    if (prev === undefined) delete process.env.FISH_TTS_MODEL;
    else process.env.FISH_TTS_MODEL = prev;
  });
});

describe("createTtsProvider", () => {
  const originalFish = process.env.FISH_API_KEY;
  const originalCartesia = process.env.CARTESIA_API_KEY;

  afterEach(() => {
    if (originalFish === undefined) delete process.env.FISH_API_KEY;
    else process.env.FISH_API_KEY = originalFish;
    if (originalCartesia === undefined) delete process.env.CARTESIA_API_KEY;
    else process.env.CARTESIA_API_KEY = originalCartesia;
  });

  it("creates Fish Audio TTS when a key is present", () => {
    const provider = createTtsProvider(null, { fishApiKey: "fish-key" });
    expect(provider.name).toBe("fish");
  });

  it("prefers a per-workspace key over the platform env key", () => {
    delete process.env.FISH_API_KEY;
    const provider = createTtsProvider(null, { fishApiKey: "workspace-fish" });
    expect(provider.name).toBe("fish");
  });

  it("throws when FISH_API_KEY is missing", () => {
    delete process.env.FISH_API_KEY;
    expect(() => createTtsProvider(null, {})).toThrow(/FISH_API_KEY/);
  });

  // OpenAI is now a second TTS provider, so this asserts Fish's own presence rather than the whole
  // list — which would otherwise depend on whether OPENAI_API_KEY happens to be set in the env.
  it("reports Fish when configured", () => {
    delete process.env.FISH_API_KEY;
    expect(availableTtsProviders({})).not.toContain("fish");
    expect(availableTtsProviders({ fishApiKey: "k" })).toContain("fish");
  });

  it("builds the OpenAI provider when it is the one asked for", () => {
    const provider = createTtsProvider("openai", { openaiApiKey: "sk-test" });
    expect(provider.name).toBe("openai");
  });

  it("fails naming OpenAI rather than silently speaking in a Fish voice", () => {
    const savedOpenAi = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    expect(() => createTtsProvider("openai", { fishApiKey: "k" })).toThrow(/OPENAI_API_KEY/);
    if (savedOpenAi) process.env.OPENAI_API_KEY = savedOpenAi;
  });

  it("builds the Cartesia provider when it is the one asked for", () => {
    const provider = createTtsProvider("cartesia", { cartesiaApiKey: "car-test" });
    expect(provider.name).toBe("cartesia");
  });

  it("fails naming Cartesia rather than silently speaking in a Fish voice", () => {
    delete process.env.CARTESIA_API_KEY;
    expect(() => createTtsProvider("cartesia", { fishApiKey: "k" })).toThrow(/CARTESIA_API_KEY/);
  });

  it("reports Cartesia availability only once a key is present", () => {
    delete process.env.CARTESIA_API_KEY;
    expect(availableTtsProviders({})).not.toContain("cartesia");
    expect(availableTtsProviders({ cartesiaApiKey: "k" })).toContain("cartesia");
  });
});

describe("parseTtsProviderName", () => {
  it("accepts fish, openai and cartesia", () => {
    expect(parseTtsProviderName("fish")).toBe("fish");
    expect(parseTtsProviderName("OpenAI")).toBe("openai");
    expect(parseTtsProviderName("Cartesia")).toBe("cartesia");
    expect(parseTtsProviderName("")).toBeNull();
    expect(parseTtsProviderName("elevenlabs")).toBeNull();
  });
});

describe("Cartesia TTS model", () => {
  it("defaults to sonic-3.6 (Sonic-2 was sunset after 2026-10-20)", async () => {
    const { CARTESIA_TTS_DEFAULT_MODEL, resolveCartesiaTtsModel } = await import(
      "@/lib/voice/tts/cartesia.provider"
    );
    expect(CARTESIA_TTS_DEFAULT_MODEL).toBe("sonic-3.6");
    expect(resolveCartesiaTtsModel()).toBe("sonic-3.6");
  });

  it("honours an explicit Sonic override, and never sends another provider's model id", async () => {
    const { resolveCartesiaTtsModel } = await import("@/lib/voice/tts/cartesia.provider");
    expect(resolveCartesiaTtsModel("sonic-3.5")).toBe("sonic-3.5");
    expect(resolveCartesiaTtsModel("gpt-4o-mini-tts")).toBe("sonic-3.6");
    expect(resolveCartesiaTtsModel("s2.1-pro-free")).toBe("sonic-3.6");
  });

  it("reads the agent's own Cartesia model ahead of the shared field", async () => {
    const { resolveCartesiaTtsModel } = await import("@/lib/voice/providers/cartesia.config.shared");
    expect(resolveCartesiaTtsModel({ cartesiaTtsModel: "sonic-3" }, "sonic-3.5")).toBe("sonic-3");
  });

  it("turns the agent's speed and volume into Cartesia's generation_config, within its ranges", async () => {
    const { cartesiaGenerationConfig } = await import("@/lib/voice/providers/cartesia.config.shared");
    expect(cartesiaGenerationConfig({})).toBeUndefined();
    expect(cartesiaGenerationConfig({ voiceSpeed: 1, volume: 1 })).toBeUndefined();
    expect(cartesiaGenerationConfig({ voiceSpeed: 2, volume: 0.1 })).toEqual({ speed: 1.5, volume: 0.5 });
    expect(cartesiaGenerationConfig({ voiceSpeed: 1.2 })).toEqual({ speed: 1.2 });
  });

  it("moves to Ink-Whisper for a language Ink-2 does not cover", async () => {
    const { resolveCartesiaSttModel } = await import("@/lib/voice/providers/cartesia.config.shared");
    expect(resolveCartesiaSttModel({}, "en-US")).toBe("ink-2");
    expect(resolveCartesiaSttModel({}, "de-DE")).toBe("ink-whisper");
    expect(resolveCartesiaSttModel({ cartesiaSttModel: "ink-whisper" }, "en")).toBe("ink-whisper");
  });
});
