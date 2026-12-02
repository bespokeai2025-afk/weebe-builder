/**
 * Is what the recogniser heard while the agent was talking the caller interrupting, or the agent's
 * own voice coming back through the caller's microphone?
 *
 * Used to stop the agent as soon as real words arrive, rather than after the caller has finished
 * speaking and the end-of-speech wait has run — by then the agent had talked over them for a
 * second or more, which reads as "you can't interrupt it". Judged by shape only: echo repeats the
 * agent's words, so text made entirely of words from the line being spoken (or the one before) is
 * treated as echo however short it is.
 *
 * Relative imports only — reachable from the voice runtime.
 */
import { looksLikePlaybackEcho } from "./graph/speech-guard.shared";

/** Shorter than this, during the first moments of an agent line, is too little to stop it for. */
export const BARGE_IN_MIN_CHARS_IN_OPENING = 12;

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Every word of `heard` is a word of `agentLine` — what an echo of that line looks like. */
export function madeOfAgentWords(heard: string, agentLine: string): boolean {
  const h = words(heard);
  if (h.length === 0) return false;
  const agent = new Set(words(agentLine));
  if (agent.size === 0) return false;
  return h.every((w) => agent.has(w));
}

export function isCallerInterruption(params: {
  heard: string;
  /** The line the agent is speaking now (may be partly generated). */
  speakingLine: string;
  /** The agent's previous complete line. */
  previousLine: string;
  /** Within the first moments of the agent's line, where echo is most likely. */
  inOpeningGrace: boolean;
  /** The recogniser's text looks like a known hallucination on silence or noise. */
  looksLikeHallucination?: boolean;
}): boolean {
  const heard = params.heard.trim();
  if (words(heard).length === 0 || heard.replace(/\s/g, "").length < 2) return false;
  if (params.looksLikeHallucination) return false;
  if (params.inOpeningGrace && heard.length < BARGE_IN_MIN_CHARS_IN_OPENING) return false;
  for (const line of [params.speakingLine, params.previousLine]) {
    if (!line.trim()) continue;
    if (madeOfAgentWords(heard, line) || looksLikePlaybackEcho(heard, line)) return false;
  }
  return true;
}
