import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AssemblyAiSttProvider,
  CartesiaSttProvider,
  DeepgramSttProvider,
  FishSttProvider,
  availableSttProviders,
  buildWav,
  createSttProvider,
  parseSttProviderName,
  resolveWebeeSttPreference,
} from "@/lib/voice/stt";

const ORIGINAL = { ...process.env };

beforeEach(() => {
  delete process.env.FISH_API_KEY;
  delete process.env.DEEPGRAM_API_KEY;
  delete process.env.ASSEMBLYAI_API_KEY;
  delete process.env.CARTESIA_API_KEY;
});
afterEach(() => {
  process.env = { ...ORIGINAL };
});

describe("createSttProvider", () => {
  it("uses Fish streaming ASR when FISH_API_KEY is set", () => {
    process.env.FISH_API_KEY = "fish";

    const provider = createSttProvider(null);
    expect(provider.name).toBe("fish");
    expect(provider.streaming).toBe(true);
  });

  it("uses Deepgram when preferred and DEEPGRAM_API_KEY is set", () => {
    process.env.DEEPGRAM_API_KEY = "dg";
    process.env.FISH_API_KEY = "fish";

    const provider = createSttProvider("deepgram");
    expect(provider).toBeInstanceOf(DeepgramSttProvider);
    expect(provider.name).toBe("deepgram");
    expect(provider.streaming).toBe(true);
  });

  it("keeps Fish when Deepgram is not selected, even if both keys exist", () => {
    process.env.FISH_API_KEY = "fish";
    process.env.DEEPGRAM_API_KEY = "dg";

    expect(createSttProvider("fish").name).toBe("fish");
    expect(createSttProvider(null).name).toBe("fish");
  });

  it("throws when FISH_API_KEY is missing", () => {
    expect(() => createSttProvider(null)).toThrow(/FISH_API_KEY/);
    expect(() => new FishSttProvider("")).toThrow(/API key/);
  });

  it("throws when Deepgram is selected without DEEPGRAM_API_KEY", () => {
    process.env.FISH_API_KEY = "fish";
    expect(() => createSttProvider("deepgram")).toThrow(/DEEPGRAM_API_KEY/);
  });

  it("uses AssemblyAI when preferred and ASSEMBLYAI_API_KEY is set", () => {
    process.env.ASSEMBLYAI_API_KEY = "aai";
    process.env.FISH_API_KEY = "fish";

    const provider = createSttProvider("assemblyai");
    expect(provider).toBeInstanceOf(AssemblyAiSttProvider);
    expect(provider.name).toBe("assemblyai");
    expect(provider.streaming).toBe(true);
  });

  it("throws when AssemblyAI is selected without ASSEMBLYAI_API_KEY", () => {
    process.env.FISH_API_KEY = "fish";
    expect(() => createSttProvider("assemblyai")).toThrow(/ASSEMBLYAI_API_KEY/);
  });

  it("uses Cartesia when preferred and CARTESIA_API_KEY is set", () => {
    process.env.CARTESIA_API_KEY = "car";
    process.env.FISH_API_KEY = "fish";

    const provider = createSttProvider("cartesia");
    expect(provider).toBeInstanceOf(CartesiaSttProvider);
    expect(provider.name).toBe("cartesia");
    expect(provider.streaming).toBe(true);
  });

  it("throws when Cartesia is selected without CARTESIA_API_KEY", () => {
    process.env.FISH_API_KEY = "fish";
    expect(() => createSttProvider("cartesia")).toThrow(/CARTESIA_API_KEY/);
  });

  // Asserted per provider rather than as a whole list: OpenAI is now a third engine and whether it
  // appears depends on OPENAI_API_KEY being present in the environment running the tests.
  it("reports availability without constructing anything", () => {
    expect(availableSttProviders()).not.toContain("fish");
    expect(availableSttProviders()).not.toContain("deepgram");
    process.env.FISH_API_KEY = "fish";
    expect(availableSttProviders()).toContain("fish");
    process.env.DEEPGRAM_API_KEY = "dg";
    expect(availableSttProviders()).toContain("deepgram");
    expect(availableSttProviders({ assemblyaiApiKey: "aai" })).toContain("assemblyai");
    expect(availableSttProviders({ cartesiaApiKey: "car" })).toContain("cartesia");
    expect(availableSttProviders({ openaiApiKey: "sk-test" })).toContain("openai");
  });
});

describe("resolveWebeeSttPreference", () => {
  it("returns fish when FISH_API_KEY is set", () => {
    process.env.FISH_API_KEY = "fish";
    expect(resolveWebeeSttPreference({})).toBe("fish");
  });

  it("honours an explicit Deepgram selection", () => {
    expect(resolveWebeeSttPreference({ webeeSttProvider: "deepgram" })).toBe("deepgram");
  });

  it("honours an explicit AssemblyAI selection", () => {
    expect(resolveWebeeSttPreference({ webeeSttProvider: "assemblyai" })).toBe("assemblyai");
  });

  it("honours an explicit Cartesia selection", () => {
    expect(resolveWebeeSttPreference({ webeeSttProvider: "cartesia" })).toBe("cartesia");
  });

  it("honours an explicit Fish selection", () => {
    process.env.FISH_API_KEY = "fish";
    process.env.DEEPGRAM_API_KEY = "dg";
    expect(resolveWebeeSttPreference({ webeeSttProvider: "fish" })).toBe("fish");
  });

  // Whisper is now a third engine, so "no Fish key" no longer means "no engine". What still must
  // hold is that Fish is not chosen without a Fish key.
  it("does not fall back to Fish when FISH_API_KEY is missing", () => {
    expect(resolveWebeeSttPreference({})).not.toBe("fish");
  });
});

describe("parseSttProviderName", () => {
  it("accepts fish, deepgram, assemblyai and openai", () => {
    expect(parseSttProviderName("fish")).toBe("fish");
    expect(parseSttProviderName("Deepgram")).toBe("deepgram");
    expect(parseSttProviderName("openai")).toBe("openai");
    expect(parseSttProviderName("AssemblyAI")).toBe("assemblyai");
    expect(parseSttProviderName("Cartesia")).toBe("cartesia");
    // The provider calls itself "whisper"; accepted as an alias for the same engine.
    expect(parseSttProviderName("whisper")).toBe("openai");
    // Vendor spelling/spacing variants for AssemblyAI.
    expect(parseSttProviderName("assembly-ai")).toBe("assemblyai");
    expect(parseSttProviderName("assembly ai")).toBe("assemblyai");
    expect(parseSttProviderName("")).toBeNull();
  });
});

describe("FishSttProvider session", () => {
  it("ignores pushed frames, since it cannot consume a live stream", async () => {
    const session = await new FishSttProvider("key").open({ sampleRate: 24_000 });

    expect(() => session.push(Buffer.alloc(480))).not.toThrow();
    expect(await session.finalizeUtterance([])).toBe("");
    session.close();
  });
});

describe("buildWav", () => {
  it("writes a canonical 44-byte header at the session's sample rate", () => {
    const pcm = Buffer.alloc(480);
    const wav = buildWav([pcm], 16_000);

    expect(wav.byteLength).toBe(44 + pcm.byteLength);
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.subarray(8, 12).toString()).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(28)).toBe(16_000 * 2);
    expect(wav.readUInt16LE(32)).toBe(2);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(pcm.byteLength);
  });

  it("concatenates frames in order", () => {
    const a = Buffer.from([1, 0, 2, 0]);
    const b = Buffer.from([3, 0, 4, 0]);

    expect(buildWav([a, b]).subarray(44)).toEqual(Buffer.concat([a, b]));
  });
});

describe("Deepgram live listen", () => {
  it("builds a linear16 URL at the cascade sample rate with keywords", async () => {
    const { buildDeepgramListenUrl, DEEPGRAM_KEEPALIVE_MS } = await import(
      "@/lib/voice/stt/deepgram"
    );
    const url = buildDeepgramListenUrl({
      sampleRate: 24_000,
      language: "en",
      keywords: ["Jumeirah", ""],
    });
    expect(url).toContain("encoding=linear16");
    expect(url).toContain("sample_rate=24000");
    expect(url).toContain("model=nova-3");
    // Nova-3 refuses `keywords` (HTTP 400): boosting must go out as `keyterm`.
    expect(url).toContain("keyterm=Jumeirah");
    expect(url).not.toContain("keywords=");
    expect(DEEPGRAM_KEEPALIVE_MS).toBeLessThan(10_000);
  });

  it("keeps `keywords` for older models and takes endpointing from the config", async () => {
    const { buildDeepgramListenUrl } = await import("@/lib/voice/stt/deepgram");
    const url = buildDeepgramListenUrl({ sampleRate: 16_000, keywords: ["Jumeirah"] }, "nova-2", { endpointingMs: 200 });
    expect(url).toContain("keywords=Jumeirah");
    expect(url).not.toContain("keyterm=");
    expect(url).toContain("endpointing=200");
  });
});

describe("Deepgram Flux listen", () => {
  it("uses /v2/listen in own-turn-detection mode with keyterms, and no language on the English model", async () => {
    const { buildDeepgramFluxUrl } = await import("@/lib/voice/stt/deepgram-flux");
    const url = buildDeepgramFluxUrl({ sampleRate: 16_000, language: "en", keywords: ["Arjav"] }, "flux-general-en");
    expect(url).toContain("wss://api.deepgram.com/v2/listen");
    expect(url).toContain("model=flux-general-en");
    expect(url).toContain("eot_threshold=1.0");
    expect(url).toContain("keyterm=Arjav");
    expect(url).not.toContain("language");
  });

  it("hints the language only on the multilingual model, and refuses rates Flux does not take", async () => {
    const { buildDeepgramFluxUrl } = await import("@/lib/voice/stt/deepgram-flux");
    expect(buildDeepgramFluxUrl({ sampleRate: 8_000, language: "es-ES" }, "flux-general-multi")).toContain("language_hint=es");
    expect(() => buildDeepgramFluxUrl({ sampleRate: 22_050 }, "flux-general-en")).toThrow(/22050/);
  });

  it("routes Flux models to the Flux session and reports Flux's capabilities", async () => {
    const { DeepgramSttProvider } = await import("@/lib/voice/stt/deepgram");
    const flux = new DeepgramSttProvider("k", "flux-general-en");
    expect(flux.capabilities.segmentFinalsBeforeEndpoint).toBe(false);
    expect(new DeepgramSttProvider("k", "nova-3").capabilities.segmentFinalsBeforeEndpoint).toBe(true);
  });
});

describe("AssemblyAI live listen", () => {
  it("builds a pcm_s16le URL at the cascade sample rate with key terms", async () => {
    const { buildAssemblyAiListenUrl, ASSEMBLYAI_KEEPALIVE_MS } = await import(
      "@/lib/voice/stt/assemblyai"
    );
    const url = buildAssemblyAiListenUrl({
      sampleRate: 24_000,
      keywords: ["Jumeirah", ""],
    });
    expect(url).toContain("wss://streaming.assemblyai.com/v3/ws");
    expect(url).toContain("encoding=pcm_s16le");
    expect(url).toContain("sample_rate=24000");
    expect(url).toContain("speech_model=universal-streaming-english");
    expect(url).toContain(encodeURIComponent(JSON.stringify(["Jumeirah"])));
    expect(ASSEMBLYAI_KEEPALIVE_MS).toBeLessThan(10_000);
  });

  it("omits keyterms_prompt when there are no keywords", async () => {
    const { buildAssemblyAiListenUrl } = await import("@/lib/voice/stt/assemblyai");
    const url = buildAssemblyAiListenUrl({ sampleRate: 16_000 });
    expect(url).not.toContain("keyterms_prompt");
  });
});

describe("Cartesia live listen", () => {
  it("defaults to Ink-2 with keyterms, and sends no language (an Ink-Whisper parameter)", async () => {
    const { buildCartesiaListenUrl } = await import("@/lib/voice/stt/cartesia");
    const url = buildCartesiaListenUrl({ sampleRate: 24_000, language: "en", keywords: ["Arjav", "Arjav", ""] });
    expect(url).toContain("model=ink-2");
    expect(url).toContain("cartesia_version=2026-08-14");
    expect(url.match(/keyterm=Arjav/g)).toHaveLength(1);
    expect(url).not.toContain("language=");
  });

  it("builds a pcm_s16le URL at the cascade sample rate with the ink-whisper model", async () => {
    const { buildCartesiaListenUrl, CARTESIA_KEEPALIVE_MS } = await import(
      "@/lib/voice/stt/cartesia"
    );
    const url = buildCartesiaListenUrl({ sampleRate: 24_000, language: "en", keywords: ["Arjav"] }, "ink-whisper");
    expect(url).toContain("wss://api.cartesia.ai/stt/websocket");
    expect(url).toContain("model=ink-whisper");
    expect(url).not.toContain("keyterm=");
    expect(url).toContain("encoding=pcm_s16le");
    expect(url).toContain("sample_rate=24000");
    expect(url).toContain("language=en");
    expect(url).toContain("cartesia_version=");
    expect(CARTESIA_KEEPALIVE_MS).toBeLessThan(180_000);
  });

  it("omits language when none is given", async () => {
    const { buildCartesiaListenUrl } = await import("@/lib/voice/stt/cartesia");
    const url = buildCartesiaListenUrl({ sampleRate: 16_000 });
    expect(url).not.toContain("language=");
  });
});

describe("Fish batch ASR (/v1/asr)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("asks for transcribe-2-pro without markers or cues, with key terms, sends no ignored prompt field, and strips any that arrive", async () => {
    const { fishTranscribe } = await import("@/lib/voice/stt/fish");
    const seen: Array<{ headers: Record<string, string>; body: FormData }> = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      seen.push({ headers: init.headers as Record<string, string>, body: init.body as FormData });
      return new Response(JSON.stringify({ text: "<|speaker:0|> Six bedrooms, [laughter] yes.", duration: 1 }), {
        status: 200,
      });
    }) as typeof fetch;

    const text = await fishTranscribe(buildWav([Buffer.alloc(320)], 16000), "key", "en-GB", ["Virani"]);
    expect(text).toBe("Six bedrooms, yes.");
    expect(seen[0]!.headers.model).toBe("transcribe-2-pro");
    expect(seen[0]!.body.getAll("keyterms")).toEqual(["Virani"]);
    expect(seen[0]!.body.get("diarize")).toBe("false");
    expect(seen[0]!.body.get("tag_audio_events")).toBe("false");
    expect(seen[0]!.body.get("language")).toBe("en");
    expect(seen[0]!.body.get("prompt")).toBeNull();
  });

  it("retries once on a 429 concurrency refusal", async () => {
    const { fishTranscribe } = await import("@/lib/voice/stt/fish");
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1
        ? new Response(JSON.stringify({ status: 429, message: "busy" }), { status: 429 })
        : new Response(JSON.stringify({ text: "Yes.", duration: 1 }), { status: 200 });
    }) as typeof fetch;

    expect(await fishTranscribe(buildWav([Buffer.alloc(320)], 16000), "key")).toBe("Yes.");
    expect(calls).toBe(2);
  });
});

describe("Fish batch key terms", () => {
  it("keep only what /v1/asr accepts: 50 characters, 8 words, 128 terms, no repeats", async () => {
    const { fishBatchKeyterms } = await import("@/lib/voice/stt/fish");
    expect(fishBatchKeyterms(["Virani", " virani ", "x".repeat(51), "one two three four five six seven eight nine", "Elm  Road"])).toEqual([
      "Virani",
      "Elm Road",
    ]);
    expect(fishBatchKeyterms(Array.from({ length: 200 }, (_, i) => `term${i}`))).toHaveLength(128);
    expect(fishBatchKeyterms(undefined)).toEqual([]);
  });
});
