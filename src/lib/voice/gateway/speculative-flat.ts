/**
 * Speculative flat-mode LLM: start generating on stable partial STT before VAD endpoint.
 */

import { gptStream, type ChatMsg } from "../llm/gpt";
import type { SpeculativeSpeechRun } from "../speculative-speech.shared";

export interface SpeculativeFlatOptions {
  apiKey: string;
  model: string;
  systemContent: string;
  history: ChatMsg[];
  partialUserText: string;
  provider?: import("../llm/gpt").VoiceLlmProvider;
  /** The agent's reply temperature — the early reply must sound like the one it stands in for. */
  temperature?: number;
  /** Tokens the request used — the call's cost meter. */
  onUsage?: (usage: import("../usage-meter.shared").LlmUsage) => void;
}

export type SpeculativeFlatRun = SpeculativeSpeechRun;

/** Start streaming a reply from a stable partial transcript. */
export function startSpeculativeFlat(options: SpeculativeFlatOptions): SpeculativeFlatRun {
  const ctrl = new AbortController();
  const tokens: string[] = [];
  const messages: ChatMsg[] = [
    { role: "system", content: options.systemContent },
    ...options.history,
    { role: "user", content: options.partialUserText },
  ];

  const done = (async () => {
    try {
      for await (const delta of gptStream(messages, {
        model: options.model,
        apiKey: options.apiKey,
        provider: options.provider,
        temperature: options.temperature,
        signal: ctrl.signal,
        maxTokens: 80,
        onUsage: options.onUsage,
      })) {
        if (ctrl.signal.aborted) break;
        tokens.push(delta);
      }
    } catch (err) {
      if (!ctrl.signal.aborted) throw err;
    }
    return tokens.join("").trim();
  })();

  return { partial: options.partialUserText, ctrl, tokens, done };
}

export { partialMatchesFinal, streamSpeculativeTokens } from "../speculative-speech.shared";
