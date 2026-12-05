/**
 * Conversation graph VM — the interpreter.
 *
 * This is the piece that replaces Retell. Retell's real product is not TTS: it is
 * executing the conversation flow graph at runtime. Until now WEBEE exported that
 * graph and flattened it into one prompt string for OpenAI Realtime, which is why
 * agents skipped steps — a flattened graph has no notion of "you are here".
 *
 * The VM keeps that position explicitly and drives the call one node at a time.
 *
 * Shape of the contract:
 *
 *   - `run(input)` is an async generator of directives. It yields until the flow
 *     needs something from the outside world (a caller utterance, a DTMF digit, a
 *     transfer outcome) and then returns.
 *   - Call `run` again with that input to resume. All state lives on the instance,
 *     so the transport layer stays a dumb pipe.
 *   - Speech is emitted as directives. Generated lines stream tokens (or sentence
 *     batches) into TTS so playback can start before the model finishes writing.
 *
 * Relative imports only — this module is reachable from vite.config.ts.
 */

import {
  compileFlow,
  interpolate,
  interpolateStaticSpeech,
  interpolateForSpeech,
  isBuilderDirection,
  nodeClassifierModel,
  nodeModel,
  type CompiledFlow,
} from "./flow";
import { shouldCaptureCollectAnswer } from "./collect-variable.shared";
import { edgeGateVars, missingGateVars, splitElseEdge } from "./required-details.shared";
import { identifierExtractionWaitMs, maxDetailReasks, speechHistoryMessages, toolArgsWaitMs } from "../engine-config.shared";
import { inferFieldKind } from "./extraction-validation.shared";
import { normaliseSpokenEmails } from "./spoken-identifiers.shared";
import { validateExtractedValue } from "./extraction-validation.shared";
import { guardPrematureWrapUpStream, replacePrematureWrapUp } from "./speech-guard.shared";
import {
  leadFieldsForTurn,
  spokenFallback,
  splitPromptParts,
  spokenExecutionFiller,
} from "./speech-prompt.shared";
import { constrainGeneratedSpeech } from "./speech-isolate.shared";
import { responseModeFromInstruction } from "./speech-mode.shared";
import {
  humaniseVariableName,
  lookupRuntimeValue,
  missingVariableNames,
  mapToolResponseVariables,
  missingVariablesRule,
  missingReadbackTask,
  missingValuesQuestion,
  referencedVariableNames,
  parseToolOutputVariables,
  withoutMissingReadbacks,
} from "./variables.shared";
import type { CallTurnTrace } from "./latency-trace";
import { promptCharCount } from "./traced-llm";
import {
  ROUTE_REPLY_TAIL,
  routeReplyInstructions,
  type RouteReplyOption,
} from "./route-reply.shared";
import {
  selectDigitEdge,
  selectEdge,
  selectGlobalNode,
  looksLikeEmailAnswer,
  looksLikePhoneAnswer,
  carriesPhoneNumber,
  looksLikeRepairRequest,
  tryHeuristicEdgeIndex,
  edgeIsTerminalOrOptOutCondition,
  userSignalsCallEnd,
  userSignalsDecline,
  type EdgeRouteDecision,
  type RouteContext,
} from "./router";
import {
  partialMatchesFinal,
  streamSpeculativeTokens,
  type SpeculativeSpeechRun,
} from "../speculative-speech.shared";
import { findRegisteredTool } from "../../runtime/tool-executor";
import type {
  AwaitUserDirective,
  ConversationNode,
  EndReason,
  FlowEdge,
  FlowNode,
  FunctionNode,
  LlmMessage,
  VariableValue,
  VmDirective,
  VmLatencyHooks,
  VmHooks,
  VmInput,
  VmLlm,
  VmOptions,
} from "./types";

/** Where a node hands control next. */
type StepResult =
  | { kind: "goto"; nodeId: string }
  | { kind: "await"; what: "user" | "digit" | "transfer" }
  | { kind: "end"; reason: EndReason };

const DEFAULT_MAX_STEPS = 25;

/**
 * Looser than the router's email check, which needs "x at y dot z": misheard corrections such as
 * "rjavirani1238. email dot com" or "Arjavvir. at gmail.com" still read as someone giving an email.
 * Shape only — an "@", the word email, a spoken "dot <word>", or a "word.word" domain — so no list of
 * providers or domains to keep up to date. Only used to decide whether to wait for this turn's
 * extraction, never to route.
 */
function soundsLikeEmail(text: string): boolean {
  return /@|\be-?mail\b|\bdot\s+[a-z]{2,}\b|\b[a-z0-9-]+\.[a-z]{2,}\b/i.test(text);
}

/**
 * True when the caller said this value in their reply. Compared on letters and digits only, with
 * spoken emails ("x at y dot com") normalised, so it does not depend on punctuation or spacing.
 */
function saidInReply(userText: string, value: VariableValue): boolean {
  const squash = (t: string) => t.toLowerCase().replace(/[^a-z0-9]/g, "");
  const v = squash(String(value ?? ""));
  if (v.length < 2) return false;
  const spoken = normaliseSpokenEmails(userText).replace(/\s+at\s+/gi, "@").replace(/\s+dot\s+/gi, ".");
  return squash(spoken).includes(v) || squash(userText).includes(v);
}

/** A variable that holds an email, judged the same way extraction validation judges it. */
function isEmailVariable(name: string): boolean {
  return inferFieldKind({ name }) === "email";
}

const TURN_RULES_BASE = [
  "You are on a live phone call. Produce ONLY the next words to speak.",
  "Follow THIS node's task only. Other topics belong to other nodes — do not ask them.",
  "Do not invent questions, bookings, addresses, or goodbyes that are not in this node's task.",
  "Do not continue a previous node's pitch. Do not read stage directions aloud.",
  // Punctuation is not cosmetic here: it is the only prosody signal the TTS gets. Without commas
  // and full stops the voice runs phrases together and lands every sentence flat, which is what
  // made the agent sound robotic no matter which voice was selected.
  "Punctuate properly — a comma wherever a person would pause for breath, and a full stop, question mark or exclamation mark to end every sentence.",
  "Never send a sentence with no terminating punctuation, and never write in all capitals.",
  "Write numbers, times and prices the way they are said aloud, not as digits or symbols.",
  // Without these two, the rule above was read as "one digit word per comma": a mobile came out
  // "zero, seven, seven, zero, zero, nine…" — a pause after every digit — even on a node whose
  // own instruction asked for grouped read-back. The node's format now wins outright.
  "If the task gives a format for reading numbers back, follow it exactly.",
  'Otherwise read a phone number in natural groups, the way a person does — "oh-seven-seven-oh-oh, nine-oh-oh, one-two-three" — never one digit at a time with a pause after each.',
  // A Fish transcript gives a mobile as one run ("9964919000"); read back, it came out
  // "nine nine six four nine one nine thousand".
  "Every digit of a phone number, reference or code is said as its own digit word, even in a group — zeros stay \"zero\" or \"oh\", never \"hundred\" or \"thousand\".",
  // Register. These are what separated "sounds scripted" from "sounds like a person" in side-by-side
  // runs against a real agent's persona and node tasks.
  "Sound like a real person on the phone, not a script: contractions, plain everyday words, a warm relaxed tone.",
  // No quoted example openers here on purpose: a list like ("Lovely.", "Perfect.") or even a
  // "don't say X" rule names the very words the model then reaches for every turn. Variation is
  // asked for in terms of the conversation itself, which it can see.
  "Often a person starts a reply by reacting briefly to what they just heard, and often they simply go straight to the next point — do whichever fits, and don't react at all when the caller only gave a bare answer.",
  "Read your own earlier replies in this conversation and do not start this one the way any of your last few started; if you have been opening with a thank-you, drop it.",
  // Without this the reaction turned into commentary — on a read-back node the model "reacted" to
  // the email the caller had just said by confirming it, and never read the mobile.
  "A reaction is only a sound of listening — never repeat, confirm, or comment on what the caller just said unless THIS node's task asks you to.",
  "Use the caller's name only occasionally, the way a person would, not in every reply.",
].join(" ");

function splitPromptScript(raw: string) {
  return splitPromptParts(raw, isBuilderDirection);
}

function buildTurnRules(raw: string, isEndNode = false): string {
  const { script, directions, task } = splitPromptScript(raw);
  const rules = [TURN_RULES_BASE];
  const noExtraQuestions = directions.some((d) => /\bdo not ask any other questions\b/i.test(d));
  const wantsFlavor = directions.some((d) => /\b(funny|quirky|humou?r|inviting)\b/i.test(d));

  if (script.trim()) {
    rules.push(
      "The task includes a script. Speak the script lines in order, keeping required names, company names, and offers intact.",
      wantsFlavor
        ? "You may add brief quirky flavor, but never skip the script or replace it with unrelated questions."
        : "Stay close to the script wording; do not invent a different pitch or question.",
    );
    if (noExtraQuestions) {
      rules.push("Do not ask any question beyond what the script already contains.");
    }
    rules.push("Use up to three short sentences when the script needs them.");
  } else if (task.trim()) {
    rules.push(
      "The node text is an instruction to you — never read it, quote it, or start with Ask / Find out / Collect.",
      "Speak one short natural question to the caller that does the task.",
      "You may give a brief example only if the task includes one (Mr or Mrs, house or flat).",
      // Was "Say ONE short sentence — under 25 words". A hard single-sentence cap left no room for
      // the brief acknowledgement people open with, so every line was a bare question — the
      // clipped shape that read as robotic. Still bounded, so replies stay quick to speak.
      "Keep it short — at most a brief acknowledgement plus what the task asks for, under 30 words — then stop.",
    );
  } else {
    rules.push(
      "Ask one question from the task, nothing else.",
      "Keep it short — at most a brief acknowledgement plus the question, under 30 words — then stop.",
    );
  }
  if (!isEndNode) {
    rules.push("The call is still in progress. Do not close, book, or say that's all you need.");
  }
  return rules.join(" ");
}

/** Ignore mid-thought fillers so the agent does not re-prompt on "uh" / "it's". */
function isFillerUtterance(text: string): boolean {
  const stripped = text
    .trim()
    .toLowerCase()
    .replace(/[.,!?…'"]/g, " ");
  const words = stripped.split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  if (words.length > 3) return false;
  const fillers = new Set([
    "uh",
    "um",
    "er",
    "ah",
    "hmm",
    "hm",
    "like",
    "so",
    "well",
    "its",
    "it",
    "i",
    "a",
    "the",
  ]);
  return words.every((w) => fillers.has(w) || w === "its" || w === "it's");
}

/** Caller is stalling without giving the requested information. */
function isHedgingUtterance(text: string): boolean {
  const t = text.trim().toLowerCase();
  return /\b(maybe later|not sure|don't know|do not know|still thinking|thinking about|hold on|hang on|wait a|one sec|just a sec|give me a sec|not now|call me back|call back later|call me after|afterwards|i'll think|let me think)\b/.test(
    t,
  );
}

/** Caller gave concrete data (phone, name, address fragment) worth acknowledging. */
function isSubstantiveAnswer(text: string): boolean {
  const t = text.trim();
  if (!t || isFillerUtterance(t) || isHedgingUtterance(t) || looksLikeRepairRequest(t))
    return false;
  if (looksLikePhoneAnswer(t)) return true;
  if (/\d/.test(t)) return true;
  const words = t.split(/\s+/).filter(Boolean);
  return words.length >= 1 && words.length <= 24 && t.length >= 2;
}

/**
 * Caller-text checks written for English. A non-English agent gets neutral answers instead — no
 * repair/filler/hedge/decline detection, every reply counts as an answer, and any reply might be a
 * question — so routing falls through to the language-neutral classifier rather than matching
 * Spanish or Hindi against English word lists.
 */
interface CallerTextRules {
  repair(text: string): boolean;
  filler(text: string): boolean;
  hedge(text: string): boolean;
  question(text: string): boolean;
  substantive(text: string): boolean;
  callEnd(text: string): boolean;
  decline(text: string): boolean;
}

function callerTextRules(english: boolean): CallerTextRules {
  if (english) {
    return {
      repair: looksLikeRepairRequest,
      filler: isFillerUtterance,
      hedge: isHedgingUtterance,
      question: looksLikeUserQuestion,
      substantive: isSubstantiveAnswer,
      callEnd: userSignalsCallEnd,
      decline: userSignalsDecline,
    };
  }
  return {
    repair: () => false,
    filler: () => false,
    hedge: () => false,
    question: () => true,
    substantive: (t) => t.trim().length > 0,
    callEnd: () => false,
    decline: () => false,
  };
}

function looksLikeUserQuestion(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return /\?/.test(t) || /^(who|what|why|how|when|where|which|huh)\b/i.test(t);
}

/**
 * Cap on concurrent speculative generation runs per turn when heuristic prediction can't narrow
 * routing to one likely destination (see `beginRouteRaceSpeech`). Most nodes needing the LLM
 * classifier have 2-3 edges; this bounds the (mostly-discarded) extra LLM calls on a node with
 * unusually many.
 */
const MAX_SPECULATIVE_FANOUT = 3;


export type SpeechWarmTarget =
  | { kind: "static"; text: string }
  | { kind: "prompt"; nodeId: string; messages: LlmMessage[]; model: string };

/**
 * A speculative run's tokens, with its timings recorded on the turn that adopted it.
 *
 * A run started before the endpoint belongs to no turn yet and marks no trace itself, so without
 * this a turn answered from one reported no model, prompt size, request or first-token time — the
 * turns where speculation worked looked like turns that never called the model. Marks keep the
 * first value, so a run that was already traced is unchanged. A first token that came before the
 * final transcript shows as a negative time: that much of the model's wait was hidden.
 */
async function* timedAdoptedRun(
  run: SpeculativeSpeechRun,
  trace: CallTurnTrace | null,
): AsyncGenerator<string> {
  if (trace) {
    if (run.promptChars !== undefined) trace.setSpeechLlm(run.model, run.promptChars);
    if (run.requestedAt !== undefined) trace.mark("llm_speech_request_start", run.requestedAt);
  }
  let first = true;
  for await (const delta of streamSpeculativeTokens(run)) {
    if (first && delta) {
      first = false;
      trace?.mark("llm_speech_first_token", run.firstTokenAt ?? Date.now());
    }
    yield delta;
  }
}

export class ConversationVm {
  private readonly compiled: CompiledFlow;
  private readonly llm: VmLlm;
  private readonly hooks: VmHooks;
  private readonly fallbackModel?: string;
  private readonly classifierModel?: string;
  private readonly strongClassifierModel?: string;
  private readonly maxStepsPerTurn: number;
  private readonly languageLock: string;
  /** English word-list checks apply only when every call language is English. */
  private readonly englishRules: boolean;
  private readonly textRules: CallerTextRules;
  /** Route-and-reply in one model call on classifier turns (see route-reply.shared.ts). */
  private readonly combinedRouting: boolean;
  private readonly declaredVariableNames: string[];
  private readonly capturedNames = new Set<string>();
  /** In-flight `extractTurnVariables` call for the current user turn, consumed once in `advance`. */
  private pendingExtraction: Promise<Record<string, VariableValue>> | null = null;

  private variables: Record<string, VariableValue>;
  private history: LlmMessage[] = [];
  private currentNodeId: string | null;
  private previousNodeId: string | null = null;
  /**
   * The node whose speech the caller heard last. When speech is built for that same node again,
   * the caller has replied without completing it (a routing miss, or a self-loop) — see
   * `buildSpeechMessages`.
   */
  private lastSpokenNodeId: string | null = null;
  /** Nodes to come back to after a `return_to_previous` global node finishes. */
  private returnStack: string[] = [];
  /**
   * Set when an extract step sends the caller back for details its exits require
   * (`required-details.shared.ts`): the step to ask from, and what is still missing. Read by that
   * step's next line, cleared once it is spoken.
   */
  private pendingDetailAsk: { nodeId: string; missing: string[] } | null = null;
  /**
   * Captured values the caller just tried to change, where the new value failed validation (a
   * misheard email with no "@"). The old value is kept, so without this the next line read it back
   * as if it were right — a caller correcting their email was read the wrong one four times.
   * Read by the next line, cleared once it is spoken.
   */
  private rejectedCorrections: string[] = [];
  /**
   * Answers to what the current step asked for that did not validate (a postcode heard as
   * "MP4123"). Nothing was saved, so without this the agent read the bad value back as if right
   * and moved on with it. Read by the next line, cleared once it is spoken.
   */
  private unusableAnswers: string[] = [];
  /** Variables that came from tool results — never asked of the turn extractor. */
  private toolOutputNames = new Set<string>();
  /**
   * A function step that finished with no exit to follow: what happened, so the agent can say so —
   * on the spot, and again if the caller replies while the call is still on that step.
   */
  private toolOutcomeNote: { nodeId: string; name: string; instruction: string } | null = null;
  /** Times each extract step has sent the caller back, reset once it moves on. */
  private detailReasks = new Map<string, number>();
  private awaiting: "user" | "digit" | "transfer" | "begin_silence" | null = null;
  private silenceAttempts = 0;
  private silenceNodeId: string | null = null;
  private ended = false;
  private started = false;
  private turnTrace: CallTurnTrace | null = null;
  private latencyHooks: VmLatencyHooks = {};
  /** Speech started on stable partial STT, keyed by predicted destination node. */
  private speculativeSpeech = new Map<string, SpeculativeSpeechRun>();
  /** Dest already spoken while the classifier was still running — skip a second line. */
  private skipSpeechNodeId: string | null = null;
  /**
   * Edge routing started on a stable partial, before the endpoint.
   *
   * The classifier call is ~1.5s here (almost all of it network), and it sits on the critical path
   * with nothing to overlap it: speculative *speech* can be pre-warmed, but the agent still cannot
   * speak until routing says which node's line to use. Starting the routing call during the
   * caller's trailing silence moves that wait off the post-endpoint path. Only adopted when the
   * final transcript still matches the partial it was decided from — see `takeSpeculativeRoute`.
   */
  private pendingRoute: {
    partial: string;
    nodeId: string;
    promise: Promise<EdgeRouteDecision>;
  } | null = null;

  constructor(options: VmOptions) {
    this.compiled = compileFlow(options.flow);
    this.llm = options.llm;
    this.hooks = options.hooks ?? {};
    this.fallbackModel = options.model;
    this.classifierModel = options.classifierModel;
    this.strongClassifierModel = options.strongClassifierModel;
    this.maxStepsPerTurn = options.maxStepsPerTurn ?? DEFAULT_MAX_STEPS;
    this.languageLock = options.languageLock?.trim() ?? "";
    this.englishRules = options.englishRules !== false;
    this.textRules = callerTextRules(this.englishRules);
    this.combinedRouting = options.routingMode === "combined" && typeof this.llm.routeAndReply === "function";
    this.declaredVariableNames = [
      ...new Set([
        ...(options.variableNames ?? []),
        ...Object.keys(options.variables ?? {}),
        ...this.compiled.variableNames,
      ]),
    ].filter(Boolean);
    this.variables = { ...(options.variables ?? {}) };
    this.currentNodeId = this.compiled.startNodeId;

    for (const warning of this.compiled.warnings) {
      this.log(`flow warning: ${warning}`);
    }
  }

  get isEnded(): boolean {
    return this.ended;
  }

  get nodeId(): string | null {
    return this.currentNodeId;
  }

  get priorNodeId(): string | null {
    return this.previousNodeId;
  }

  /** Snapshot of collected variables, for post-call analysis and webhooks. */
  getVariables(): Record<string, VariableValue> {
    return { ...this.variables };
  }

  /**
   * A step toward Retell's approach to turn-taking: they use a dedicated trained model scoring
   * completion probability from audio + transcript + context, dozens of times a second — not
   * buildable here (no training data/model-serving infra for that). This is the closer, honest
   * approximation available with what already exists: when the text-only endpointing heuristic
   * (`resolveEndpointHangoverMs` in `turn-commit.shared.ts`) is genuinely unsure whether a partial
   * is finished, ask the same fast classifier already used for routing to judge from conversation
   * *content*, not just silence duration — the same principle Retell's model applies, at a much
   * smaller scale.
   *
   * Deliberately narrow: only ever called for the ambiguous case (the caller isn't asked about on
   * every partial — see the call site in `cascade-session.ts`), and its result only ever EXTENDS
   * patience, never shortens it, matching `resolveEndpointHangoverMs`'s own safety rule. If this
   * call fails or times out, the caller must treat that as "no signal" and keep the heuristic's
   * own decision — never block or degrade the turn on it.
   */
  async isLikelyStillSpeaking(partialText: string): Promise<boolean> {
    const text = partialText.trim();
    if (!text) return false;
    const node = this.currentNode();
    const askedFor = node?.instruction?.text ? `The agent just asked: "${node.instruction.text.slice(0, 200)}"` : "";
    const messages: LlmMessage[] = [
      ...this.history,
      {
        role: "system",
        content: [
          askedFor,
          `The caller's reply so far, still being transcribed: "${text}"`,
          "Judge only from whether this reads as a finished thought — not whether it fully answers the question.",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ];
    try {
      const index = await this.llm.classify(
        messages,
        ["the caller has finished this thought", "the caller is mid-sentence, more is coming"],
        { model: this.classifierModel },
      );
      return index === 1;
    } catch {
      // No signal — the caller (cascade-session.ts) keeps the heuristic's own decision.
      return false;
    }
  }

  /**
   * Merge variables in from outside the graph — an API/workflow result, a
   * contact record loaded mid-call, anything the host resolves asynchronously.
   *
   * Until now variables could only be written by the VM's own nodes (extract,
   * tool output, collected answers), so a host holding, say, freshly fetched
   * appointment slots had no way to make them available to `{{available_slots}}`.
   *
   * Precedence is last-write-wins against a single flat store, matching how
   * every other writer behaves: the newest value for a name is the one the next
   * node resolves against. Nodes are never rewritten — only this store is.
   */
  setVariables(values: Record<string, VariableValue>): void {
    this.rememberVariables(values);
  }

  getTranscript(): LlmMessage[] {
    return [...this.history];
  }

  /** Diagnostics from compiling the flow (dropped nodes, dangling edges, …). */
  getWarnings(): string[] {
    return [...this.compiled.warnings];
  }

  /** Attach per-turn latency marks from the cascade session. */
  setTurnTrace(trace: CallTurnTrace | null): void {
    this.turnTrace = trace;
  }

  getTurnTrace(): CallTurnTrace | null {
    return this.turnTrace;
  }

  setLatencyHooks(hooks: VmLatencyHooks): void {
    this.latencyHooks = hooks;
  }

  setSpeculativeSpeech(nodeId: string, run: SpeculativeSpeechRun | null): void {
    const prev = this.speculativeSpeech.get(nodeId);
    if (prev && prev !== run) prev.ctrl.abort();
    if (run) this.speculativeSpeech.set(nodeId, run);
    else this.speculativeSpeech.delete(nodeId);
  }

  clearSpeculativeSpeech(): void {
    for (const run of this.speculativeSpeech.values()) run.ctrl.abort();
    this.speculativeSpeech.clear();
  }

  /**
   * If a heuristic edge from the current node matches `userText`, return the
   * first speakable chunk of the destination static_text node (for TTS pre-warm).
   */
  peekStaticSpeechAfterHeuristic(userText: string): string | null {
    const target = this.peekSpeechWarmTarget(userText);
    return target?.kind === "static" ? target.text : null;
  }

  /**
   * Predict the next speakable output when a heuristic or Always edge matches
   * partial/final STT.
   */
  peekSpeechWarmTarget(userText: string): SpeechWarmTarget | null {
    const destId = this.predictedAdvanceNodeId(userText);
    if (!destId) return null;
    return this.speechWarmForNode(destId);
  }

  /**
   * High-confidence next node from Always / heuristic / floor-skip.
   * Used to start TTS while the classifier is still in flight.
   */
  predictedAdvanceNodeId(userText: string): string | null {
    const node = this.currentNode();
    if (!node) return null;
    // Built on English heuristics; other languages wait for the classifier.
    if (!this.englishRules) return null;
    if (!userText.trim() || this.textRules.repair(userText) || this.textRules.filler(userText)) {
      return null;
    }

    const always = (node as { always_edge?: FlowEdge }).always_edge;
    if (always?.destination_node_id) {
      return this.resolvePredictedDest(always.destination_node_id);
    }

    const usable = (node.edges ?? []).filter((e) => e.destination_node_id);
    if (usable.length === 0) return null;

    const conditions = usable.map((e) =>
      interpolate(e.transition_condition.prompt.trim(), this.variables),
    );
    const lastAgent = this.history.filter((m) => m.role === "assistant").at(-1)?.content ?? "";
    const index = tryHeuristicEdgeIndex(conditions, userText, lastAgent);
    if (index === null || index < 0 || index >= usable.length) return null;
    const destId = usable[index]!.destination_node_id!;
    return this.resolvePredictedDest(destId);
  }

  private resolvePredictedDest(destId: string): string {
    return destId;
  }

  private instantSpeechForNode(destId: string): string | null {
    const dest = this.compiled.nodes.get(destId);
    if (!dest?.instruction) return null;
    const mode = responseModeFromInstruction(dest.instruction.type);
    if (mode === "llm") return null;
    const raw = String(dest.instruction.text ?? "").trim();
    if (!raw || /^NO_RESPONSE_NEEDED$/i.test(raw)) return null;
    if (this.readsValueStillBeingCaptured(raw)) return null;
    return interpolateStaticSpeech(raw, this.variables) || null;
  }

  /**
   * A fixed line that reads back a detail with no value yet, while this turn's extraction is still
   * running. The caller has usually just said it ("In 2023" → "Ok {{business_start_date}}, correct?"):
   * spoken now, the line comes out as "Ok, correct?".
   */
  private readsValueStillBeingCaptured(raw: string): boolean {
    return !!this.pendingExtraction && missingVariableNames(raw, this.variables).length > 0;
  }

  /**
   * Let this turn's extraction fill the values a fixed line reads before it is spoken, waiting no
   * longer than the identifier wait. Left in place for the turn's own consumer, which applies it
   * again (harmless) and reports the captured values.
   */
  private async awaitValuesThisLineReads(raw: string): Promise<void> {
    const pending = this.pendingExtraction;
    if (!pending || !this.readsValueStillBeingCaptured(raw)) return;
    const captured = await Promise.race([
      pending,
      new Promise<null>((r) => setTimeout(() => r(null), identifierExtractionWaitMs())),
    ]);
    if (captured && Object.keys(captured).length > 0) this.rememberVariables(captured);
  }

  private consumeSkipSpeech(nodeId: string): boolean {
    if (this.skipSpeechNodeId !== nodeId) return false;
    this.skipSpeechNodeId = null;
    return true;
  }

  private speechWarmForNode(destId: string): SpeechWarmTarget | null {
    const dest = this.compiled.nodes.get(destId);
    if (!dest?.instruction) return null;

    const raw = String(dest.instruction.text ?? "").trim();
    const mode = responseModeFromInstruction(dest.instruction.type);
    if (mode === "static") {
      if (!raw || /^NO_RESPONSE_NEEDED$/i.test(raw)) return null;
      if (this.readsValueStillBeingCaptured(raw)) return null;
      const spoken = interpolateStaticSpeech(raw, this.variables);
      return spoken ? { kind: "static", text: spoken } : null;
    }
    if (!raw || /^NO_RESPONSE_NEEDED$/i.test(raw)) return null;

    const messages = this.buildSpeechMessages(dest, raw);
    const model = nodeModel(dest, this.compiled, this.fallbackModel) ?? this.fallbackModel ?? "";
    if (!this.llm.generateStream) return null;
    return { kind: "prompt", nodeId: dest.id, messages, model };
  }

  /**
   * Retell overlap: start the likely next line while the classifier runs.
   * prepareSpeech reuses the stream when the chosen dest matches.
   */
  private beginRouteRaceSpeech(userText: string): void {
    if (!this.llm.generateStream) return;
    const node = this.currentNode();
    if (!node) return;

    const target = this.peekSpeechWarmTarget(userText);
    if (target) {
      // Heuristic already predicts the destination with confidence — `selectEdge`'s own step 5
      // uses the same heuristic, so real routing for this turn will almost always resolve the
      // same way without ever reaching the classifier. One speculative run covers it.
      if (target.kind === "static") {
        this.latencyHooks.onSpeculativeTts?.(target.text);
      } else {
        this.startSpeculativeRun(target, userText);
      }
      return;
    }

    // Combined routing writes the reply in the routing call itself: drafting every destination's
    // line alongside it would only spend tokens on lines that call already makes.
    if (this.combinedRouting) return;

    // No confident heuristic prediction — this is exactly the case where real routing is about
    // to fall through to `selectEdge`'s LLM classifier, measured as the single slowest step in a
    // turn (1-2.3s). Waiting for that and only THEN starting response generation stacks both
    // instead of overlapping them. So fan out speculative generation across every plausible
    // destination of this node concurrently with the classifier call instead of guessing one —
    // `keepSpeculativeFor` (called once routing actually resolves, in `afterUserTurn`) aborts and
    // discards whichever runs lose. Cost: extra, mostly-discarded LLM calls, but only on turns
    // that needed a classifier call anyway — traded for cutting those two steps from serial to
    // parallel.
    let started = 0;
    for (const destId of this.fanoutCandidates(node, userText)) {
      if (started >= MAX_SPECULATIVE_FANOUT) break;
      const warm = this.speechWarmForNode(destId);
      if (!warm) continue;
      if (warm.kind === "static") {
        this.latencyHooks.onSpeculativeTts?.(warm.text);
        continue;
      }
      if (this.startSpeculativeRun(warm, userText)) started++;
    }
  }

  /**
   * Start edge routing from a stable partial, so the classifier call overlaps the caller's
   * trailing silence instead of following it.
   *
   * Only worth doing when routing is actually going to need the classifier: if
   * `predictedAdvanceNodeId` already has a confident answer, the real routing call resolves from
   * the same heuristic in single-digit milliseconds and there is nothing to hide.
   */
  beginSpeculativeRoute(partial: string): boolean {
    // Combined routing makes its one call on the final transcript, reply included.
    if (this.combinedRouting) return false;
    const node = this.currentNode();
    if (!node?.edges?.length) return false;
    if (!partial.trim() || this.textRules.repair(partial)) return false;
    if (this.predictedAdvanceNodeId(partial)) return false;
    if (this.pendingRoute?.partial === partial && this.pendingRoute.nodeId === node.id) return false;

    const ctx: RouteContext = {
      ...this.routeContext(node),
      // The partial is not in `this.history` yet; `selectEdge` reads the caller's words from there.
      history: [...this.history, { role: "user", content: partial }],
    };
    const promise = selectEdge(node.edges, ctx, this.llm).catch(
      (): EdgeRouteDecision => ({ edge: null, method: "none" }),
    );
    this.pendingRoute = { partial, nodeId: node.id, promise };
    return true;
  }

  /** Drop a speculative route whose partial no longer reflects what the caller said. */
  clearSpeculativeRoute(): void {
    this.pendingRoute = null;
  }

  /**
   * The speculative route for this turn, if it is still valid for `finalText`.
   *
   * Two guards. The transcript must still match what the decision was made from, the same test
   * `prepareSpeech` applies to speculative speech. And the decision must be one the classifier
   * actually produced — a heuristic/equation/unconditional result is re-derived post-endpoint in
   * single-digit milliseconds, and re-deriving it avoids reusing a verdict that was computed
   * against variables which may since have changed.
   */
  private takeSpeculativeRoute(
    node: FlowNode,
    finalText: string,
  ): Promise<EdgeRouteDecision | null> | null {
    const pending = this.pendingRoute;
    this.pendingRoute = null;
    if (!pending || pending.nodeId !== node.id) return null;
    if (!partialMatchesFinal(pending.partial, finalText)) return null;
    return pending.promise.then((decision) =>
      decision.method === "llm" || decision.method === "none" ? decision : null,
    );
  }

  /** Every destination worth warming from `node` when routing has not resolved yet. */
  private fanoutCandidates(node: FlowNode, userText: string): string[] {
    const candidates = new Set<string>();
    for (const e of node.edges ?? []) {
      if (e.destination_node_id) candidates.add(e.destination_node_id);
    }
    const elseDest = (node as { else_edge?: FlowEdge }).else_edge?.destination_node_id;
    if (
      elseDest &&
      this.textRules.substantive(userText) &&
      !this.textRules.filler(userText) &&
      !this.textRules.hedge(userText)
    ) {
      candidates.add(elseDest);
    }
    if (
      (node.type === "conversation" || node.type === "end") &&
      node.instruction?.type === "prompt"
    ) {
      candidates.add(node.id);
    }
    return [...candidates];
  }

  /**
   * Destinations to warm from a still-growing partial transcript, before the endpoint fires.
   *
   * Same candidate set `beginRouteRaceSpeech` fans out across, exposed so the gateway can start
   * those generations during the caller's trailing silence (a measured ~800ms hangover) instead of
   * only after it. `peekSpeechWarmTarget` already covers the case where a heuristic predicts one
   * destination confidently; this is for the rest, which is where the classifier — and therefore
   * the slowest turns — live. Returns prompt targets only: a static destination needs no LLM call,
   * and nodes with a run already in flight are skipped so a growing partial cannot stack duplicates.
   */
  speechWarmFanout(
    userText: string,
    limit = MAX_SPECULATIVE_FANOUT,
  ): Array<Extract<SpeechWarmTarget, { kind: "prompt" }>> {
    if (!this.llm.generateStream) return [];
    const node = this.currentNode();
    if (!node) return [];
    const out: Array<Extract<SpeechWarmTarget, { kind: "prompt" }>> = [];
    for (const destId of this.fanoutCandidates(node, userText)) {
      if (out.length >= limit) break;
      const warm = this.speechWarmForNode(destId);
      if (warm?.kind !== "prompt") continue;
      if (this.speculativeSpeech.has(warm.nodeId)) continue;
      out.push(warm);
    }
    return out;
  }

  /**
   * Start the reply for `target` from a transcript the caller may not have finished, before the
   * endpoint — the gateway's pre-endpoint work.
   *
   * Goes through the same client as the turn's own reply (its token limit, temperature, duplicate
   * hedging and first-word deadline), replacing any run already in flight for that node, since the
   * caller has said more since it started. It used to call the provider directly with a 64-token
   * cap and none of those, so an adopted reply could stop mid-sentence and a stalled provider was
   * waited on for the transport's 25 s. Untraced: the turn does not exist yet, and the turn that
   * adopts the run records its timings (`prepareSpeech`).
   */
  startPreEndpointSpeech(target: Extract<SpeechWarmTarget, { kind: "prompt" }>, partial: string): void {
    this.startSpeculativeRun(target, partial, { replace: true, untraced: true });
  }

  /**
   * Start one speculative generation run. Without `replace`, false if one is already in flight for
   * this node.
   */
  private startSpeculativeRun(
    target: Extract<SpeechWarmTarget, { kind: "prompt" }>,
    userText: string,
    options: { replace?: boolean; untraced?: boolean } = {},
  ): boolean {
    if (this.speculativeSpeech.has(target.nodeId)) {
      if (!options.replace) return false;
      this.setSpeculativeSpeech(target.nodeId, null);
    }

    const ctrl = new AbortController();
    const tokens: string[] = [];
    const timing: { firstTokenAt?: number } = {};
    const requestedAt = Date.now();
    const started = this.llm.generateStream!(target.messages, {
      model: target.model,
      signal: ctrl.signal,
      ...(options.untraced ? { untraced: true } : {}),
    });
    const done = (async () => {
      try {
        const stream = started instanceof Promise ? await started : started;
        if (!stream) return "";
        for await (const delta of stream) {
          if (ctrl.signal.aborted) break;
          if (delta && timing.firstTokenAt === undefined) timing.firstTokenAt = Date.now();
          tokens.push(delta);
        }
      } catch {
        /* aborted or provider error — prepareSpeech falls back */
      }
      return tokens.join("").trim();
    })();
    const run: SpeculativeSpeechRun = {
      partial: userText,
      ctrl,
      tokens,
      done,
      requestedAt,
      get firstTokenAt() {
        return timing.firstTokenAt;
      },
      model: target.model,
      promptChars: promptCharCount(target.messages),
    };
    this.speculativeSpeech.set(target.nodeId, run);
    return true;
  }

  /**
   * This turn's client for `selectEdge` in combined mode: the quick rules still run first, and only
   * the classifier step becomes one `workflow_reply` call whose reply is handed to the chosen step.
   */
  private routeReplyLlm(node: FlowNode, latestUser: string): VmLlm {
    return {
      ...this.llm,
      classify: (messages, choices, opts) => this.classifyWithReply(node, latestUser, messages, choices, opts),
    };
  }

  /**
   * The classifier step as one route-and-reply call. Returns `selectEdge`'s choice index.
   *
   * Fail-closed: a transition that is not an option, or none at all, is "none of these" — the
   * agent stays on the step. Only a failed request (an error before any transition) falls back to
   * the ordinary classifier, so routing still works when the provider rejects tool calls.
   */
  private async classifyWithReply(
    node: FlowNode,
    latestUser: string,
    messages: LlmMessage[],
    choices: string[],
    opts: Parameters<VmLlm["classify"]>[2],
  ): Promise<number> {
    const noneIndex = choices.length - 1;
    const edges = opts?.edges ?? [];
    if (edges.length !== noneIndex || !this.llm.routeAndReply) return this.llm.classify(messages, choices, opts);

    const prompt = this.buildRouteReplyMessages(node, edges);
    const model = nodeModel(node, this.compiled, this.fallbackModel);
    const ctrl = new AbortController();
    const requestedAt = Date.now();
    let call: ReturnType<NonNullable<VmLlm["routeAndReply"]>>;
    try {
      call = this.llm.routeAndReply(prompt, { model, signal: ctrl.signal });
    } catch (err) {
      this.log(`combined routing could not start (${errMessage(err)}) — using the classifier`);
      return this.llm.classify(messages, choices, opts);
    }

    // Buffer the reply from the first token, exactly like a speculative run, so the chosen step's
    // speech adopts it without waiting for the call to finish.
    const tokens: string[] = [];
    const timing: { firstTokenAt?: number } = {};
    const done = (async () => {
      try {
        for await (const delta of call.reply) {
          if (ctrl.signal.aborted) break;
          if (delta && timing.firstTokenAt === undefined) timing.firstTokenAt = Date.now();
          tokens.push(delta);
        }
      } catch {
        /* aborted or provider error — prepareSpeech falls back */
      }
      return tokens.join("").trim();
    })();

    let transition: number | null;
    try {
      transition = await call.transition;
    } catch (err) {
      ctrl.abort();
      this.log(`combined routing failed (${errMessage(err)}) — using the classifier`);
      return this.llm.classify(messages, choices, opts);
    }

    if (transition === null || !Number.isInteger(transition) || transition < 0 || transition > edges.length) {
      ctrl.abort();
      this.log(`combined routing returned transition ${String(transition)} — not an option, staying`);
      return noneIndex;
    }
    const destId = transition === 0 ? node.id : edges[transition - 1]!.destination_node_id!;
    const dest = this.compiled.nodes.get(destId);
    const speaksGenerated =
      !!dest &&
      (dest.type === "conversation" || dest.type === "end") &&
      responseModeFromInstruction(dest.instruction?.type) === "llm";
    const existing = this.speculativeSpeech.get(destId);
    if (!speaksGenerated || (existing && partialMatchesFinal(existing.partial, latestUser))) {
      // A fixed line or an action runs as authored; a reply already drafted before the endpoint
      // for this step started earlier and is kept.
      ctrl.abort();
    } else {
      this.setSpeculativeSpeech(destId, {
        partial: latestUser,
        ctrl,
        tokens,
        done,
        requestedAt,
        get firstTokenAt() {
          return timing.firstTokenAt;
        },
        model,
        promptChars: promptCharCount(prompt),
      });
    }
    return transition === 0 ? noneIndex : transition - 1;
  }

  /** What the agent's line must do at `node`: its script or task, variables filled. */
  private speechTaskOf(node: FlowNode): string {
    const { raw, readbackTask } = this.speakablePrompt(String(node.instruction?.text ?? "").trim());
    const interpolated = interpolateForSpeech(raw, this.variables);
    const { script, task } = splitPromptScript(interpolated);
    return [script.trim() || task.trim() || interpolated.trim(), readbackTask].filter(Boolean).join("\n").slice(0, 1_500);
  }

  /**
   * A prompt step's text for its spoken line. Sentences that read a value nobody has given yet
   * come out (`withoutMissingReadbacks`), and `readbackTask` says what to do in their place —
   * otherwise the script line keeps the gap and the model says it ("I have your last name as is
   * that correct?" on a live call).
   */
  private speakablePrompt(raw: string): { raw: string; readbackTask: string | null; askMissing: string | null } {
    const { text, dropped, lines } = withoutMissingReadbacks(raw, missingVariableNames(raw, this.variables), this.variables);
    return { raw: text, readbackTask: missingReadbackTask(dropped, lines), askMissing: missingValuesQuestion(dropped) };
  }

  private routeReplyOption(edge: FlowEdge): RouteReplyOption {
    const dest = this.compiled.nodes.get(edge.destination_node_id ?? "");
    const condition = interpolate(String(edge.transition_condition?.prompt ?? "").trim(), this.variables) || "Continue";
    const stepName = dest?.name || dest?.id || "next step";
    if (!dest) return { condition, stepName, task: null, selfSpeaking: "is not in this flow" };
    const conversational = dest.type === "conversation" || dest.type === "end";
    if (!conversational) return { condition, stepName, task: null, selfSpeaking: "is an action the system runs" };
    if (responseModeFromInstruction(dest.instruction?.type) !== "llm") {
      return { condition, stepName, task: null, selfSpeaking: "says a fixed line" };
    }
    const raw = String(dest.instruction?.text ?? "").trim();
    const missing = missingVariablesRule(missingVariableNames(raw, this.variables));
    return { condition, stepName, task: this.speechTaskOf(dest), ...(missing ? { note: missing } : {}) };
  }

  /**
   * The combined call's prompt. The opening block is the call-wide prefix every speech prompt
   * starts with, so the provider's prompt cache still applies; then what is known, the routing
   * options with each destination's task, the recent conversation, and the closing instruction.
   */
  private buildRouteReplyMessages(node: FlowNode, edges: readonly FlowEdge[]): LlmMessage[] {
    const system: string[] = [...this.callWideSpeechSystem()];
    const raw = String(node.instruction?.text ?? "").trim();
    system.push(buildTurnRules(interpolate(raw, this.variables), node.type === "end"));
    const known = [...this.capturedNames]
      .map((key) => {
        const value = this.variables[key];
        return value === undefined || value === null || !String(value).trim() ? "" : `${key}=${String(value)}`;
      })
      .filter(Boolean);
    if (known.length) system.push(`Collected this call (use these, do not re-ask): ${known.join("; ")}`);
    system.push(
      routeReplyInstructions({
        currentStep: node.name || node.id,
        currentTask: this.speechTaskOf(node),
        options: edges.map((e) => this.routeReplyOption(e)),
      }),
    );
    return [
      { role: "system", content: system.join("\n") },
      ...this.history.slice(-speechHistoryMessages()),
      { role: "system", content: ROUTE_REPLY_TAIL },
    ];
  }

  private keepSpeculativeFor(nodeId: string): void {
    for (const [id, run] of this.speculativeSpeech) {
      if (id === nodeId) continue;
      run.ctrl.abort();
      this.speculativeSpeech.delete(id);
    }
  }

  /**
   * Advance the flow with one input, yielding directives until it blocks again.
   */
  async *run(input: VmInput): AsyncGenerator<VmDirective> {
    if (this.ended) return;

    switch (input.type) {
      case "begin": {
        if (this.started) return;
        this.started = true;
        if (!this.currentNodeId) {
          yield this.fail("", "flow has no executable start node");
          yield { type: "end_call", nodeId: "", reason: "error" };
          this.ended = true;
          return;
        }
        // `begin_after_user_silence_ms` (Retell's setting, and the builder's Begin step): wait up to
        // that long for the caller, then greet — or greet as soon as they speak. It means the same
        // whichever side is set to speak first. A user-first start with no such wait stays silent
        // until spoken to, which is how inbound flows avoid talking over a caller's greeting.
        // A user-first start used to ignore the wait and hold forever for a callee who said nothing.
        const beginSilence = this.beginSilenceMs();
        if (beginSilence > 0) {
          this.log(`waiting up to ${beginSilence}ms for the caller before greeting`);
          this.awaiting = "begin_silence";
          yield { type: "await_user", nodeId: this.currentNodeId, silenceTimeoutMs: beginSilence };
          return;
        }
        if (this.compiled.startSpeaker === "user") {
          this.awaiting = "user";
          yield this.awaitUserDirective(this.currentNodeId);
          return;
        }
        yield* this.advance(this.currentNodeId);
        return;
      }

      case "silence_timeout": {
        if (this.awaiting === "begin_silence") {
          this.awaiting = null;
          yield* this.advance(this.currentNodeId!);
          return;
        }
        yield* this.afterSilenceTimeout();
        return;
      }

      case "user_utterance": {
        if (this.awaiting === "begin_silence") {
          this.awaiting = "user";
        }
        this.resetSilenceAttempts();
        const text = input.text.trim();
        if (!text) return;
        this.history.push({ role: "user", content: text });
        // Fired, not awaited — runs concurrently with edge routing inside `afterUserTurn`, and is
        // primarily consumed in `advance` (before the next node speaks, so a node confirming what
        // was just said sees the real value). Some replies don't advance at all — a repair
        // ("what?"), or routing simply finding no matching edge and re-prompting the same node —
        // and `advance` is never called for those, so it never gets consumed there. This is the
        // fallback for exactly that: if it's still pending once the turn is otherwise done, apply
        // it now. Safe to apply after the fact here specifically because a no-advance turn's own
        // speech is a re-ask/clarification, never a confirmation of what the caller just said, so
        // there's nothing in this turn's own speech that needed the value a moment earlier.
        this.pendingExtraction = this.extractTurnVariables(text);
        yield* this.afterUserTurn();
        if (this.pendingExtraction) {
          const pending = this.pendingExtraction;
          this.pendingExtraction = null;
          const captured = await pending;
          if (Object.keys(captured).length > 0) {
            this.rememberVariables(captured);
            yield { type: "variables", nodeId: this.currentNodeId ?? "", values: captured };
          }
        }
        return;
      }

      case "digit": {
        const node = this.currentNode();
        this.history.push({ role: "user", content: `[pressed ${input.digit}]` });
        if (!node) {
          yield* this.afterUserTurn();
          return;
        }
        const edge = await selectDigitEdge(
          node.edges ?? [],
          input.digit,
          this.routeContext(node),
          this.llm,
        );
        if (edge?.destination_node_id) {
          yield* this.advance(edge.destination_node_id);
          return;
        }
        // No branch claims this digit; fall back to ordinary routing so a
        // catch-all condition still works.
        yield* this.afterUserTurn();
        return;
      }

      case "transfer_result": {
        const node = this.currentNode();
        this.awaiting = null;
        if (input.ok) {
          this.ended = true;
          yield { type: "end_call", nodeId: node?.id ?? "", reason: "transferred" };
          return;
        }
        const failedEdge = (node as { edge?: FlowEdge } | undefined)?.edge;
        if (failedEdge?.destination_node_id) {
          yield* this.advance(failedEdge.destination_node_id);
          return;
        }
        this.ended = true;
        yield { type: "end_call", nodeId: node?.id ?? "", reason: "dead_end" };
        return;
      }

      case "reminder": {
        // The wait may have already resolved by the time this tick lands (the caller spoke,
        // or the node advanced) — a stale reminder must not speak over whatever is happening
        // now, and must not re-affirm an await state nothing is actually waiting on any more.
        if (this.awaiting !== "user" && this.awaiting !== "begin_silence") return;
        const node = this.currentNode();
        yield { type: "speak", nodeId: node?.id ?? "", text: input.text, interruptible: true };
        yield { ...this.awaitUserDirective(node?.id ?? this.currentNodeId), isReminderReaffirmation: true };
        return;
      }
    }
  }

  /**
   * Understand what the caller just said against every variable the flow knows about — genuinely,
   * via the same LLM extraction `execExtract`/`llm.ts` uses, not by guessing which single field a
   * reply belongs to from regex keyword matches against the node's instruction text. The regex
   * version (`inferCollectVariableName` + `FIELD_HINTS`) is what stored a multi-fact correction
   * verbatim into one field, and what kept failing to "catch properly" no matter how many more
   * keyword patterns got added to it — a fundamentally different problem (guessing intent from
   * wording) than validation (checking a value already understood to belong to a field makes
   * sense for it, which `validateExtractedValue` below still does — that's a legitimate safety
   * net, not intent-guessing, and stays).
   *
   * Started concurrently with edge routing (see the "user_utterance" case and `advance`, which
   * consumes this) rather than awaited here, so understanding every turn properly doesn't add
   * serial latency on top of routing — by the time routing resolves, this has usually been running
   * in the background for the same stretch of time already.
   */
  private async extractTurnVariables(userText: string): Promise<Record<string, VariableValue>> {
    const node = this.currentNode();
    if (!node || node.type !== "conversation") return {};
    if (!shouldCaptureCollectAnswer(userText)) return {};
    // Tool results are not something the caller says: asking the extractor for them made every
    // extraction slower (20+ extra fields after a calendar lookup) and risked overwriting them.
    const names = [...new Set([...this.declaredVariableNames, ...Object.keys(this.variables)])].filter(
      (n) => !this.toolOutputNames.has(n),
    );
    if (names.length === 0) return {};

    const fields = names.map((n) => ({
      name: n,
      description: humaniseVariableName(n),
      type: "string",
    }));
    try {
      // The strong classifier model when one is configured, falling back to the fast classifier,
      // then the node's own full response model — this is a structured pull-these-fields-out-of-text
      // task, the same shape as routing's own classify() call, not a conversational generation one,
      // so it never needs the full node model. But unlike routing (usually choosing among a handful
      // of edges), extraction has to pick correctly among every declared variable on the flow (can be
      // 20+) from a single short reply, every turn — a mistake here silently drops or misattributes a
      // field rather than just picking a slightly worse edge, so it's worth the strong classifier's
      // extra bit of latency over the plain fast one. Still far cheaper than the full node model,
      // which was the actual latency bug (see `advance`'s bounded wait on `pendingExtraction`).
      const extracted = await this.llm.extract(this.history, fields, {
        model:
          this.strongClassifierModel ?? this.classifierModel ?? nodeModel(node, this.compiled, this.fallbackModel),
      });
      const valid: Record<string, VariableValue> = {};
      // Only the details this step is asking for can be "an answer that did not come through" — a
      // stray guess about some other field must not make the agent ask about something else.
      const askedForNow = new Set(referencedVariableNames(String(node.instruction?.text ?? "")));
      for (const [key, value] of Object.entries(extracted)) {
        const current = this.variables[key];
        const hasValue = current !== undefined && current !== null && String(current).trim() !== "";
        // Only block capture for a value SEEDED before the call (CRM/lead data, never touched by
        // `rememberVariables`) — a value captured live during this call stays overwritable, or a
        // caller correcting themselves never gets applied to the variable CRM/post-call data
        // actually reads, even though the agent's next line already reads the correction back
        // correctly off conversation history.
        const checked = validateExtractedValue({ name: key }, value);
        // …unless the caller said the new value in this very reply: that is a correction ("Email is
        // nathanbrett1994@icloud.com"), and the booking must go out with it, not the passed-in one.
        if (hasValue && !this.capturedNames.has(key) && !(checked !== null && saidInReply(userText, checked))) continue;
        if (checked !== null) valid[key] = checked;
        else if (hasValue && String(value ?? "").trim() && String(value).trim() !== String(current).trim()) {
          // A new value for something already captured, which did not validate — a correction we
          // could not use. Keep the old value, but stop the agent treating it as confirmed.
          if (!this.rejectedCorrections.includes(key)) this.rejectedCorrections.push(key);
        } else if (!hasValue && String(value ?? "").trim() && askedForNow.has(key) && !this.unusableAnswers.includes(key)) {
          this.unusableAnswers.push(key);
        }
      }
      // "No, my email is a RG Avvi… whatever": the caller says the email is wrong but nothing usable
      // came out of it at all. The old email must not be read back as right either.
      if (soundsLikeEmail(userText) && /\b(no|not|wrong|incorrect|isn'?t)\b/i.test(userText)) {
        const gotEmail = Object.keys(valid).some(isEmailVariable);
        if (!gotEmail) {
          for (const k of this.capturedNames) {
            if (isEmailVariable(k) && String(this.variables[k] ?? "").trim() && !this.rejectedCorrections.includes(k)) {
              this.rejectedCorrections.push(k);
            }
          }
        }
      }
      return valid;
    } catch (err) {
      this.log(`turn extraction failed on node "${node.id}": ${errMessage(err)}`);
      return {};
    }
  }

  private rememberVariables(values: Record<string, VariableValue>): void {
    this.variables = { ...this.variables, ...values };
    for (const key of Object.keys(values)) this.capturedNames.add(key);
  }

  /**
   * Decide where a caller's reply takes the flow.
   *
   * Global nodes are checked first — they are the flow's interrupt handlers, so a
   * request to reach a human must win over the current step's own edges.
   */
  /**
   * Route the caller's latest reply from the current step.
   * `globalsChecked`: the global nodes were already checked for this same reply (we're re-routing
   * it from the step a return-to-previous global node handed back to), so don't pay for it twice.
   */
  private async *afterUserTurn(globalsChecked = false): AsyncGenerator<VmDirective> {
    const node = this.currentNode();
    this.latencyHooks.onRouteStart?.();

    const latestUser = this.history.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const warm = this.peekStaticSpeechAfterHeuristic(latestUser);
    if (warm) this.latencyHooks.onSpeculativeTts?.(warm);

    const ctx = this.routeContext(node);

    if (this.compiled.globalNodes.length > 0 && !globalsChecked) {
      this.turnTrace?.mark("graph_route_global_start");
      const globalRoute = await selectGlobalNode(this.compiled.globalNodes, ctx, this.llm);
      this.turnTrace?.recordRoute("global", globalRoute.method);
      this.turnTrace?.mark("graph_route_global_end");
      const hit = globalRoute.hit;
      if (hit && hit.node.id !== node?.id) {
        if (hit.returnToPrevious && node) this.returnStack.push(node.id);
        yield* this.advance(hit.node.id);
        return;
      }
    }

    if (!node) {
      this.ended = true;
      yield { type: "end_call", nodeId: "", reason: "dead_end" };
      return;
    }

    // User-first flows stay silent on begin. The first caller line must still
    // get a spoken reply from this node — "hello" is not filler, and a heuristic
    // match onto an empty branch is how test calls went mute.
    const agentHasSpoken = this.history.some((m) => m.role === "assistant");
    if (!agentHasSpoken && (node.type === "conversation" || node.type === "end")) {
      this.log(`first caller turn with no agent line yet — speaking "${node.id}"`);
      yield* this.yieldSpeech(node);
      this.awaiting = "user";
      yield this.awaitUserDirective(node.id);
      return;
    }

    if (this.textRules.repair(latestUser)) {
      const last =
        this.history
          .filter((m) => m.role === "assistant")
          .at(-1)
          ?.content?.trim() ?? "";
      const replay = last && !last.split("\n").some((line) => isBuilderDirection(line)) ? last : "";
      if (replay) {
        this.history.push({ role: "assistant", content: replay });
        this.lastSpokenNodeId = node.id;
        yield { type: "speak", nodeId: node.id, text: replay, interruptible: true };
      } else {
        yield* this.yieldSpeech(node);
      }
      this.awaiting = "user";
      yield this.awaitUserDirective(node.id);
      return;
    }

    const alwaysEdge = (node as { always_edge?: FlowEdge }).always_edge;
    if (
      alwaysEdge?.destination_node_id &&
      latestUser.trim() &&
      !this.textRules.filler(latestUser) &&
      !this.textRules.repair(latestUser)
    ) {
      this.keepSpeculativeFor(alwaysEdge.destination_node_id);
      yield* this.advance(alwaysEdge.destination_node_id);
      return;
    }

    this.beginRouteRaceSpeech(latestUser);

    // Exits that test variables ("{{email}} exists") must see what the caller said in THIS reply.
    // Extraction runs alongside routing and normally lands after it, so such an exit used to read
    // the value one turn late: the caller gives their email, the step asks for it again, and only
    // the next reply moves on. Only steps with such exits wait; every other step routes at once.
    let routeCtx = ctx;
    let gated = false;
    // Same for a reply that carries an email or phone number — usually a correction. The agent's
    // next line reads such values back, so it must see the new one (or know it could not be used)
    // rather than repeat the old one.
    // Phone-shaped by digit count: any four digits in a row ("In 2023", "28 December 2001") used to
    // hold the turn for the full wait as if it were a number to read back.
    const carriesIdentifier =
      looksLikeEmailAnswer(latestUser) || carriesPhoneNumber(latestUser) || soundsLikeEmail(latestUser);
    const gatedOnVars = edgeGateVars(node.edges).length > 0;
    if (this.pendingExtraction && (gatedOnVars || carriesIdentifier)) {
      const pending = this.pendingExtraction;
      // Exits that test variables need the value, so they wait for it. A reply that merely carries
      // an email or number waits only briefly (extraction can take 3–4 s): past that the turn goes
      // on and the value lands when extraction finishes.
      const captured = gatedOnVars
        ? await pending
        : await Promise.race([
            pending,
            new Promise<null>((r) => setTimeout(() => r(null), identifierExtractionWaitMs())),
          ]);
      if (captured) {
        this.pendingExtraction = null;
        if (Object.keys(captured).length > 0) {
          this.rememberVariables(captured);
          yield { type: "variables", nodeId: node.id, values: captured };
        }
        routeCtx = this.routeContext(node);
        gated = true;
      }
    }

    const predicted = this.predictedAdvanceNodeId(latestUser);
    const instant =
      !gated && predicted && !this.textRules.question(latestUser) ? this.instantSpeechForNode(predicted) : null;

    this.turnTrace?.mark("graph_route_edge_start");
    // A routing call already started against this turn's partial resolves here for free; the
    // `?? selectEdge(...)` arm covers both "nothing was started" and "what was started is no
    // longer usable" (transcript moved on, or it resolved without needing the classifier). A gated
    // step routes afresh: a decision made before this turn's values landed may be stale.
    const speculativeRoute = gated ? null : this.takeSpeculativeRoute(node, latestUser);
    const routeLlm = this.combinedRouting ? this.routeReplyLlm(node, latestUser) : this.llm;
    const freshRoute = () => selectEdge(node.edges ?? [], routeCtx, routeLlm);
    const edgePromise = speculativeRoute
      ? speculativeRoute.then((decision) => decision ?? freshRoute())
      : freshRoute();

    if (instant && predicted) {
      this.latencyHooks.onSpeculativeTts?.(instant);
      this.history.push({ role: "assistant", content: instant });
      this.lastSpokenNodeId = predicted;
      yield {
        type: "speak",
        nodeId: predicted,
        text: instant,
        interruptible: true,
      };
      this.skipSpeechNodeId = predicted;
    }

    const edgeRoute = await edgePromise;
    this.turnTrace?.recordRoute("edge", edgeRoute.method);
    this.turnTrace?.mark("graph_route_edge_end");
    const edge = edgeRoute.edge;
    if (edge?.destination_node_id) {
      this.traceLog(
        "TRANSITION",
        `${node.id} → ${edge.destination_node_id}`,
        `${edgeRoute.method}: ${String(edge.transition_condition?.prompt ?? "")
          .replace(/\s+/g, " ")
          .slice(0, 80)}`,
      );
      const resolved = this.resolvePredictedDest(edge.destination_node_id);
      if (
        this.skipSpeechNodeId &&
        this.skipSpeechNodeId !== edge.destination_node_id &&
        this.skipSpeechNodeId !== resolved
      ) {
        this.skipSpeechNodeId = null;
      }
      this.keepSpeculativeFor(edge.destination_node_id);
      yield* this.advance(edge.destination_node_id);
      return;
    }
    this.skipSpeechNodeId = null;

    const elseEdge = (node as { else_edge?: FlowEdge }).else_edge;
    const elseDest = elseEdge?.destination_node_id;
    const elseIsTerminal =
      !!elseDest &&
      (this.compiled.nodes.get(elseDest)?.type === "end" ||
        edgeIsTerminalOrOptOutCondition(String(elseEdge?.transition_condition?.prompt ?? "")) ||
        /\b(appointment|booked|wrap up|goodbye)\b/i.test(
          String(elseEdge?.transition_condition?.prompt ?? ""),
        ));
    if (
      elseDest &&
      this.textRules.substantive(latestUser) &&
      !this.textRules.filler(latestUser) &&
      !this.textRules.hedge(latestUser) &&
      !this.textRules.repair(latestUser) &&
      (!elseIsTerminal || this.textRules.callEnd(latestUser) || this.textRules.decline(latestUser))
    ) {
      this.log(`routing miss on "${node.id}" — following else_edge`);
      this.keepSpeculativeFor(elseDest);
      yield* this.advance(elseDest);
      return;
    }

    // A node with nowhere to go has finished its job. If we got here through a
    // `return_to_previous` global jump, that is the moment to unwind — otherwise
    // the interrupt handler would repeat itself every turn.
    // Their reply to the interrupt step belongs to the step they left: route it from there. Re-running
    // that step instead re-said its line (a whole greeting, verbatim) and dropped what they'd just
    // said — "can I book a visit?" after a question was answered with the greeting again.
    const hasExit = (node.edges ?? []).some((e) => e.destination_node_id);
    if (!hasExit && this.returnStack.length > 0) {
      const back = this.returnStack.pop()!;
      if (this.compiled.nodes.has(back)) {
        this.log(`back from "${node.id}" to "${back}" — routing the caller's reply from there`);
        if (this.currentNodeId) this.previousNodeId = this.currentNodeId;
        this.currentNodeId = back;
        yield* this.afterUserTurn(true);
        return;
      }
    }

    // No edge matched — stay on this step. Static nodes may re-speak verbatim;
    // prompt nodes acknowledge substantive answers so the caller is not left in silence.
    if (this.textRules.filler(latestUser) || this.textRules.hedge(latestUser)) {
      this.log(`staying silent on "${node.id}" — filler/hedge "${latestUser.slice(0, 40)}"`);
      this.awaiting = "user";
      yield this.awaitUserDirective(node.id);
      return;
    }
    if (node.type !== "conversation" && node.type !== "end") {
      if (this.textRules.callEnd(latestUser) || this.textRules.decline(latestUser)) {
        const endId = this.findEndNodeId();
        if (endId && endId !== node.id) {
          yield* this.advance(endId);
          return;
        }
        this.ended = true;
        yield { type: "end_call", nodeId: node.id, reason: "user_hangup" };
        return;
      }
      if (node.type === "function" && this.toolOutcomeNote?.nodeId === node.id) {
        // Still on a function step whose result led nowhere: keep talking about it, not silence.
        this.log(`routing miss on "${node.id}" — answering from the tool's outcome`);
        yield* this.speakToolOutcome(node);
        this.awaiting = "user";
        yield this.awaitUserDirective(node.id);
        return;
      }
      this.log(`routing miss on "${node.id}" — staying on ${node.type}, not generating speech`);
      this.awaiting = "user";
      yield this.awaitUserDirective(node.id);
      return;
    }
    if (responseModeFromInstruction(node.instruction?.type) !== "llm") {
      // A fixed line the caller has already heard isn't read out again word for word (a repair —
      // "sorry, what?" — replays it above). Reply to what they said and ask again in fresh words.
      const line = interpolateStaticSpeech(String(node.instruction?.text ?? ""), this.variables).trim();
      if (line) {
        this.log(`routing miss on "${node.id}" — fixed line already heard, replying in fresh words`);
        const rephrase = {
          ...node,
          instruction: {
            type: "prompt",
            text:
              `The caller has already heard this step's line: "${line}". Don't say it again. ` +
              "Reply briefly to what they just said (answer it if they asked something), then ask for what this line was asking, in fresh words.",
          },
        } as FlowNode;
        this.keepSpeculativeFor(node.id);
        yield* this.yieldSpeech(rephrase);
        this.awaiting = "user";
        yield this.awaitUserDirective(node.id);
        return;
      }
      yield* this.advance(node.id);
      return;
    }
    // Retell stay: keep talking from this node's prompt. Never read the prompt
    // aloud — generate the next line from it.
    this.log(`routing miss on "${node.id}" — staying, generating from this node`);
    this.keepSpeculativeFor(node.id);
    yield* this.yieldSpeech(node);
    this.awaiting = "user";
    yield this.awaitUserDirective(node.id);
  }

  /** Execute nodes until the flow blocks or ends. */
  private async *advance(startNodeId: string): AsyncGenerator<VmDirective> {
    // Used to wait here on a turn-extraction call started concurrently with edge routing (see the
    // "user_utterance" case), bounded to EXTRACTION_WAIT_BUDGET_MS — the idea being that routing
    // had already given it a head start, so little or no extra wait should be needed. That only
    // held when routing itself was slow (an LLM classify() call). Once routing got fast (most
    // edges resolve via the heuristic matcher in single-digit ms, or the strong-classifier
    // escalation got tightened — see needsStrongClassifier in flow.ts), extraction barely got any
    // concurrent head start at all, so this wait was timing out on essentially every turn,
    // adding its full ~400ms budget onto `stt_to_node_loaded_ms` for nothing. Removed outright:
    // the `user_utterance` case's own fallback consumption point (after that turn's
    // `afterUserTurn()` returns, which is what calls this generator) always picks up a still-
    // pending extraction from there instead — a node's speech just won't reflect a value the
    // caller only mentioned in the same breath that triggered this transition, same as the
    // existing no-advance (repair/re-ask) case already behaves.
    this.turnTrace?.mark("graph_advance_start");
    let nodeId: string | null = startNodeId;
    let steps = 0;

    while (nodeId && !this.ended) {
      if (++steps > this.maxStepsPerTurn) {
        yield this.fail(
          nodeId,
          `exceeded ${this.maxStepsPerTurn} steps in one turn; flow may loop`,
        );
        this.ended = true;
        yield { type: "end_call", nodeId, reason: "step_limit" };
        return;
      }

      const node = this.compiled.nodes.get(nodeId);
      if (!node) {
        yield this.fail(nodeId, `node "${nodeId}" does not exist`);
        this.ended = true;
        yield { type: "end_call", nodeId, reason: "dead_end" };
        return;
      }

      if (this.currentNodeId && this.currentNodeId !== nodeId) {
        this.previousNodeId = this.currentNodeId;
        this.resetSilenceAttempts();
      }
      this.currentNodeId = nodeId;
      this.turnTrace?.mark("graph_node_loaded");

      const result = yield* this.executeNode(node);

      if (result.kind === "await") {
        this.awaiting = result.what;
        this.traceLog("NODE_AWAIT", node.id, result.what);
        if (result.what === "user") yield this.awaitUserDirective(node.id);
        this.turnTrace?.mark("graph_advance_end");
        return;
      }
      if (result.kind === "end") {
        this.ended = true;
        this.traceLog("NODE_COMPLETE", node.id, result.reason);
        this.log(`flow ended at node "${node.id}" reason=${result.reason}`);
        yield { type: "end_call", nodeId: node.id, reason: result.reason };
        this.turnTrace?.mark("graph_advance_end");
        return;
      }
      this.traceLog("NODE_COMPLETE", node.id);
      nodeId = result.nodeId;
    }
    this.turnTrace?.mark("graph_advance_end");
  }

  // ─── Node executors ─────────────────────────────────────────────────────────

  private async *executeNode(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    this.traceLog("NODE_ENTER", node.id, node.name ?? node.type);
    switch (node.type) {
      case "conversation":
        return yield* this.execConversation(node);
      case "end":
        return yield* this.execEnd(node);
      case "branch":
        return yield* this.execBranch(node);
      case "extract_dynamic_variables":
        return yield* this.execExtract(node);
      case "function":
        return yield* this.execFunction(node);
      case "press_digit":
        return yield* this.execPressDigit(node);
      case "sms":
        return yield* this.execSms(node);
      case "code":
        return yield* this.execCode(node);
      case "transfer_call":
        return yield* this.execTransfer(node);
      case "agent_swap":
        return yield* this.execAgentSwap(node);
    }
  }

  private async *execConversation(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    if (!this.consumeSkipSpeech(node.id)) {
      yield* this.yieldSpeech(node);
    }
    if (this.pendingDetailAsk?.nodeId === node.id) this.pendingDetailAsk = null;
    const skip = (node as { skip_response_edge?: FlowEdge }).skip_response_edge;
    if (skip?.destination_node_id) {
      return { kind: "goto", nodeId: skip.destination_node_id };
    }
    // A conversation node always hands the floor back, even with no outgoing
    // edges — the caller may still be mid-thought, and silence timeouts are the
    // transport's job, not the graph's.
    return { kind: "await", what: "user" };
  }

  private async *execEnd(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    if (!this.consumeSkipSpeech(node.id)) {
      yield* this.yieldSpeech(node);
    }
    return { kind: "end", reason: "flow_ended" };
  }

  private async *execBranch(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    const elseEdge = (node as { else_edge?: FlowEdge }).else_edge;
    const edgeRoute = await selectEdge(node.edges ?? [], this.routeContext(node), this.llm);
    const chosen = edgeRoute.edge ?? elseEdge;
    return this.follow(chosen, node);
  }

  private async *execExtract(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    const declared = Array.isArray((node as { variables?: unknown[] }).variables)
      ? ((node as { variables: Array<Record<string, unknown>> }).variables ?? [])
      : [];
    const fields = declared
      .map((v) => ({
        name: String(v.name ?? "").trim(),
        description: String(v.description ?? ""),
        type: String(v.type ?? "string"),
        choices: Array.isArray(v.choices) ? (v.choices as string[]) : undefined,
      }))
      .filter((f) => f.name);

    if (fields.length > 0) {
      try {
        const instruction = node.instruction?.text?.trim();
        const messages = instruction
          ? [...this.history, { role: "system" as const, content: instruction }]
          : this.history;
        const values = await this.llm.extract(messages, fields, {
          model: nodeModel(node, this.compiled, this.fallbackModel),
        });
        if (Object.keys(values).length > 0) {
          this.rememberVariables(values);
          yield { type: "variables", nodeId: node.id, values };
        }
      } catch (err) {
        // Extraction is best-effort: a missing variable should not kill the call,
        // and downstream conditions can still route on the transcript.
        this.log(`extraction failed on node "${node.id}": ${errMessage(err)}`);
      }
    }

    // Retell's extract-variable node is a capture step, not a branch point — it always advances
    // once the value is fetched. A condition that fails to match must not dead-end the call, so
    // fall back to an explicit else_edge (round-tripped from Retell-imported flows) and, failing
    // that, the node's own last declared edge — the conventional single "continue" path when the
    // author added just one, exactly the common case for this node type.
    const { main, elseEdge } = splitElseEdge(node.edges, (node as { else_edge?: FlowEdge }).else_edge);
    const edgeRoute = await selectEdge(main, this.routeContext(node), this.llm);
    if (edgeRoute.edge || elseEdge) {
      this.detailReasks.delete(node.id);
      return this.follow(edgeRoute.edge ?? elseEdge, node);
    }

    // Nothing matched and the author drew no else exit. When the exits test variables that are
    // still empty, this step is a gate ("don't move on without the email"): following the last
    // exit anyway — the old fallback — walked straight through it. Go back to the step that asked,
    // and have it ask for just what is missing. Bounded, so a caller who will not give a detail is
    // not looped forever: after `maxDetailReasks` attempts the call moves on as before, and the log says what
    // was never captured.
    const missing = missingGateVars(node.edges, this.variables);
    const askFrom = this.lastSpokenNodeId;
    const asker = askFrom ? this.compiled.nodes.get(askFrom) : undefined;
    const tries = this.detailReasks.get(node.id) ?? 0;
    const maxTries = maxDetailReasks((node as { max_detail_reasks?: unknown }).max_detail_reasks);
    if (missing.length > 0 && askFrom && asker?.type === "conversation" && tries < maxTries) {
      this.detailReasks.set(node.id, tries + 1);
      this.pendingDetailAsk = { nodeId: askFrom, missing };
      // A reply pre-generated for that step does not know what is missing.
      this.setSpeculativeSpeech(askFrom, null);
      this.traceLog(
        "TRANSITION",
        `${node.id} → ${askFrom}`,
        `missing ${missing.join(", ")} — asking again (${tries + 1}/${maxTries})`,
      );
      return { kind: "goto", nodeId: askFrom };
    }
    if (missing.length > 0) {
      this.log(
        `extract "${node.id}": moving on without ${missing.join(", ")} after ${tries} attempt(s)`,
      );
    }
    this.detailReasks.delete(node.id);
    return this.follow(node.edges?.[node.edges.length - 1], node);
  }

  private async *execFunction(node: FunctionNode): AsyncGenerator<VmDirective, StepResult> {
    const toolId = String(node.tool_id ?? "").trim() || `tool-${node.id}`;
    const registered = findRegisteredTool(this.compiled.tools, String(node.name ?? ""), toolId);
    // Work out the arguments while the "one moment…" line is spoken, not after it: the two used to
    // run back to back, and with the tool call itself a function step took 5–9 s.
    const argsPromise = this.buildToolArgs(node, registered);
    const filler = node.speak_during_execution
      ? spokenExecutionFiller(interpolate(String(node.execution_message_description ?? "").trim(), this.variables))
      : "";

    const invocation = {
      toolId: String(registered?.tool_id ?? registered?.name ?? toolId),
      toolName: String(registered?.name ?? node.name ?? toolId).trim() || toolId,
      toolType: String(node.tool_type ?? "local"),
      url: node.url
        ? interpolate(String(node.url), this.variables)
        : typeof registered?.url === "string"
          ? interpolate(registered.url, this.variables)
          : typeof registered?.api_url === "string"
            ? interpolate(String(registered.api_url), this.variables)
            : undefined,
      timeoutMs: typeof node.timeout === "number" ? node.timeout : undefined,
      method:
        typeof (node as { method?: string }).method === "string"
          ? (node as { method: string }).method
          : undefined,
      headers: interpolateHeaders(
        (node as { headers?: Record<string, string> }).headers,
        this.variables,
      ),
      body:
        typeof (node as { body?: string }).body === "string"
          ? interpolate(String((node as { body: string }).body), this.variables)
          : undefined,
      mcpTool:
        typeof (node as { mcp_tool?: string }).mcp_tool === "string"
          ? interpolate(String((node as { mcp_tool: string }).mcp_tool), this.variables)
          : undefined,
      args: {} as Record<string, unknown>,
      variables: { ...this.variables },
    };

    this.traceLog("FUNCTION_START", node.id, invocation.toolName);

    const run = async () => {
      invocation.args = await argsPromise;
      this.traceLog("FUNCTION_ARGS", node.id, JSON.stringify(invocation.args).slice(0, 160));
      if (!this.hooks.executeTool) {
        this.log(`no executeTool hook; node "${node.id}" tool "${toolId}" skipped`);
        return { ok: false, output: JSON.stringify({ error: "no tool executor configured" }) };
      }
      try {
        return await this.hooks.executeTool(invocation);
      } catch (err) {
        return { ok: false, output: JSON.stringify({ error: errMessage(err) }) };
      }
    };

    const finishFunction = async (): Promise<StepResult> => {
      const edgeRoute = await selectEdge(node.edges ?? [], this.routeContext(node), this.llm);
      const chosen = edgeRoute.edge ?? (node.else_edge as FlowEdge | undefined);
      if (chosen?.destination_node_id) {
        this.toolOutcomeNote = null;
        return this.follow(chosen, node);
      }
      this.traceLog("FUNCTION_WAIT", node.id, "no outgoing edge — staying after tool");
      return { kind: "await", what: "user" };
    };
    const speaksAfter = (registered as { speak_after_execution?: unknown } | undefined)?.speak_after_execution;

    // `wait_for_result: false` is Retell's fire-and-forget mode: the flow moves on
    // immediately and the tool's result never influences routing.
    // The tool starts now; the "one moment…" line is spoken while it runs, not before it.
    const outcomePromise = run();
    if (filler) yield { type: "speak", nodeId: node.id, text: filler, interruptible: true };

    if (node.wait_for_result === false) {
      void outcomePromise
        .then((outcome) => {
          this.traceLog(
            "FUNCTION_RESULT",
            node.id,
            `${outcome.ok ? "ok" : "fail"} ${truncate(outcome.output, 120)}`,
          );
        })
        .catch(() => {});
      return finishFunction();
    }

    const outcome = await outcomePromise;
    this.traceLog(
      "FUNCTION_RESULT",
      node.id,
      `${outcome.ok ? "ok" : "fail"} ${truncate(outcome.output, 160)}`,
    );
    this.toolOutcomeNote = {
      nodeId: node.id,
      name: invocation.toolName,
      instruction: outcome.ok
        ? `The "${invocation.toolName}" step has finished. Its result: ${truncate(outcome.output, 400)}. ` +
          "Tell the caller briefly, in plain words, what this means for them, then ask how they would like to continue."
        : `The "${invocation.toolName}" step did not work: ${truncate(outcome.output, 200)}. ` +
          "Tell the caller briefly and kindly that you could not complete it just now. Do not say it was done. " +
          "Offer what can be done instead — trying again, or someone following up — and ask which they would prefer.",
    };
    const fromOutput = parseToolOutputVariables(invocation.toolName, outcome.output);
    const declaredMapping = (registered as { response_variables?: Record<string, unknown> } | undefined)
      ?.response_variables;
    const declared = mapToolResponseVariables(outcome.output, declaredMapping);
    // Everything the tool returned stays usable in this call's prompts and conditions. What is
    // reported as captured on the call (webhooks, CRM, post-call) is the tool's declared outputs
    // when it declares any — Retell's behaviour — not every field of its response.
    const mergedVars = { ...fromOutput, ...(outcome.variables ?? {}), ...declared };
    if (Object.keys(mergedVars).length > 0) {
      this.rememberVariables(mergedVars);
      for (const k of Object.keys(mergedVars)) this.toolOutputNames.add(k);
      const declaresOutputs = Object.keys(declaredMapping ?? {}).some((k) => k.trim());
      const reported = declaresOutputs ? declared : mergedVars;
      if (Object.keys(reported).length > 0) {
        yield { type: "variables", nodeId: node.id, values: reported };
      }
    }
    yield {
      type: "tool_call",
      nodeId: node.id,
      toolId,
      toolName: invocation.toolName,
      result: outcome.output,
      ok: outcome.ok,
    };
    // Routing conditions like "the booking succeeded" can only be judged if the
    // result is part of the conversation the router sees.
    this.history.push({
      role: "system",
      content: `Tool "${invocation.toolName}" ${outcome.ok ? "returned" : "failed"}: ${truncate(outcome.output, 800)}`,
    });

    // A hang-up tool ends the call wherever it is wired, without needing the
    // flow author to also attach an `end` node.
    if (outcome.endCall) return { kind: "end", reason: "flow_ended" };

    if (!outcome.ok && node.else_edge?.destination_node_id) {
      return { kind: "goto", nodeId: node.else_edge.destination_node_id };
    }
    const next = await finishFunction();
    // Nowhere to go: say what happened rather than leave the caller in silence — a failed booking
    // used to end on "One moment while I book that in" and then only "Are you still there?". After a
    // success the tool's own speak_after_execution decides, as on Retell.
    if (next.kind === "await" && (!outcome.ok || speaksAfter === true)) {
      yield* this.speakToolOutcome(node);
    }
    return next;
  }

  /** A line about the last tool's outcome, spoken from the function step (see `toolOutcomeNote`). */
  private async *speakToolOutcome(node: FlowNode): AsyncGenerator<VmDirective> {
    const note = this.toolOutcomeNote;
    if (!note || note.nodeId !== node.id) return;
    const spoken: FlowNode = {
      id: node.id,
      type: "conversation",
      name: node.name,
      instruction: { type: "prompt", text: note.instruction },
    } as FlowNode;
    yield* this.yieldSpeech(spoken);
  }

  private async *execPressDigit(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    yield* this.yieldSpeech(node);
    const pauseDetectionMs =
      typeof (node as { pause_detection_ms?: number }).pause_detection_ms === "number"
        ? (node as { pause_detection_ms: number }).pause_detection_ms
        : 1000;
    yield {
      type: "await_digit",
      nodeId: node.id,
      pauseDetectionMs,
      digitTimeoutMs:
        typeof (node as { digit_timeout_ms?: number }).digit_timeout_ms === "number"
          ? (node as { digit_timeout_ms: number }).digit_timeout_ms
          : undefined,
      retryCount:
        typeof (node as { retry_count?: number }).retry_count === "number"
          ? (node as { retry_count: number }).retry_count
          : undefined,
    };
    return { kind: "await", what: "digit" };
  }

  private async *execSms(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    const message = interpolate(String(node.instruction?.text ?? "").trim(), this.variables);
    let ok = false;
    if (!this.hooks.sendSms) {
      this.log(`no sendSms hook; node "${node.id}" cannot send`);
    } else if (!message) {
      this.log(`node "${node.id}" has no SMS body`);
    } else {
      try {
        ok = await this.hooks.sendSms(message, { ...this.variables });
      } catch (err) {
        this.log(`sendSms failed on node "${node.id}": ${errMessage(err)}`);
      }
    }
    yield { type: "sms", nodeId: node.id, message, ok };

    const edges = node as { success_edge?: FlowEdge; failed_edge?: FlowEdge };
    const chosen = ok ? edges.success_edge : edges.failed_edge;
    // Fall back to the other branch only when the matching one is missing, so a
    // half-configured node still progresses.
    return this.follow(chosen ?? edges.success_edge ?? edges.failed_edge, node);
  }

  private async *execCode(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    const code = String((node as { code?: string }).code ?? "");
    if (code.trim() && this.hooks.runCode) {
      try {
        const values = await this.hooks.runCode(code, { ...this.variables });
        if (values && Object.keys(values).length > 0) {
          this.rememberVariables(values);
          yield { type: "variables", nodeId: node.id, values };
        }
      } catch (err) {
        this.log(`code node "${node.id}" failed: ${errMessage(err)}`);
      }
    } else if (code.trim()) {
      // Running flow-authored JavaScript in this process would be an RCE sink, so
      // there is no default evaluator; a host must opt in with a sandbox.
      this.log(`code node "${node.id}" skipped: no runCode hook configured`);
    }

    const edgeRoute = await selectEdge(node.edges ?? [], this.routeContext(node), this.llm);
    return this.follow(edgeRoute.edge, node);
  }

  private async *execTransfer(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    const destination = await this.resolveTransferDestination(node);
    const option = (node as { transfer_option?: Record<string, unknown> }).transfer_option ?? {};
    const failedEdge = (node as { edge?: FlowEdge }).edge;

    if (!destination) {
      this.log(`node "${node.id}" has no resolvable transfer destination`);
      yield this.fail(node.id, "transfer destination could not be resolved");
      if (failedEdge?.destination_node_id) {
        return { kind: "goto", nodeId: failedEdge.destination_node_id };
      }
      return { kind: "end", reason: "error" };
    }

    const transferType = String(option.type ?? "cold_transfer");
    const handoffText = (value: unknown): string | undefined => {
      if (!value || typeof value !== "object") return undefined;
      const opt = value as Record<string, unknown>;
      if (opt.type === "static_message" && typeof opt.message === "string") return opt.message.trim() || undefined;
      // A "prompt" handoff is meant to brief an LLM on what to say; the native
      // transport has no briefing LLM in the transfer path, so the author's own
      // text is spoken verbatim — the common case (a plain sentence) works
      // identically either way, and this stays generic rather than inventing wording.
      if (typeof opt.prompt === "string") return opt.prompt.trim() || undefined;
      return undefined;
    };
    const ringMs =
      typeof option.agent_detection_timeout_ms === "number"
        ? option.agent_detection_timeout_ms
        : typeof option.transfer_ring_duration_ms === "number"
          ? option.transfer_ring_duration_ms
          : undefined;

    yield {
      type: "transfer_call",
      nodeId: node.id,
      destination,
      transferType,
      sipHeaders: (node as { custom_sip_headers?: Record<string, string> }).custom_sip_headers,
      warmOptions:
        transferType === "warm_transfer" || transferType === "agentic_warm_transfer"
          ? {
              publicHandoffText: handoffText(option.public_handoff_option),
              privateHandoffText: handoffText(option.private_handoff_option),
              ringTimeoutMs: ringMs,
              showTransfereeAsCaller: Boolean(option.show_transferee_as_caller),
              onHoldMusic: typeof option.on_hold_music === "string" ? option.on_hold_music : undefined,
            }
          : undefined,
    };
    // The host reports the outcome so the transfer-failed edge stays reachable.
    return { kind: "await", what: "transfer" };
  }

  private async *execAgentSwap(node: FlowNode): AsyncGenerator<VmDirective, StepResult> {
    const agentId = String((node as { agent_id?: string }).agent_id ?? "").trim();
    if (!agentId) {
      yield this.fail(node.id, "agent_swap node has no agent_id");
      const edge = (node as { edge?: FlowEdge }).edge;
      if (edge?.destination_node_id) return { kind: "goto", nodeId: edge.destination_node_id };
      return { kind: "end", reason: "error" };
    }
    yield {
      type: "agent_swap",
      nodeId: node.id,
      agentId,
      agentVersion: (node as { agent_version?: number | string }).agent_version,
    };
    return { kind: "end", reason: "agent_swapped" };
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  /**
   * Take an edge, honouring a pending `return_to_previous` global jump when the
   * branch simply runs out of graph.
   */
  private follow(edge: FlowEdge | null | undefined, node: FlowNode): StepResult {
    if (edge?.destination_node_id) {
      this.traceLog("TRANSITION", `${node.id} → ${edge.destination_node_id}`);
      return { kind: "goto", nodeId: edge.destination_node_id };
    }
    const returnTo = this.returnStack.pop();
    if (returnTo) return { kind: "goto", nodeId: returnTo };
    this.log(`node "${node.id}" (${node.type}) has no matching outgoing edge`);
    return { kind: "end", reason: "dead_end" };
  }

  /** Emit speech for a node and record the assistant line once playback can start. */
  private async *yieldSpeech(
    node: FlowNode,
    options: { interruptible?: boolean } = {},
  ): AsyncGenerator<VmDirective> {
    const speech = await this.prepareSpeech(node);
    if (!speech) {
      this.traceLog("TTS_SKIP", node.id, "empty");
      this.log(`no speakable text on "${node.id}" — caller would hear silence`);
      return;
    }

    if (speech.kind === "static") {
      this.traceLog("TTS_START", node.id, speech.text.slice(0, 120));
      this.history.push({ role: "assistant", content: speech.text });
      this.lastSpokenNodeId = node.id;
      yield {
        type: "speak",
        nodeId: node.id,
        text: speech.text,
        interruptible: options.interruptible,
      };
      this.traceLog("TTS_END", node.id);
      return;
    }

    const prefix = speech.prefix?.trim() ?? "";
    const stream = speech.stream;
    const fallback = speech.fallback;
    if (prefix) {
      this.traceLog("TTS_START", node.id, prefix.slice(0, 120));
      yield {
        type: "speak",
        nodeId: node.id,
        text: prefix,
        interruptible: options.interruptible,
      };
    }

    let resolveText!: (text: string) => void;
    const textDone = new Promise<string>((resolve) => {
      resolveText = resolve;
    });

    async function* collectTokens(): AsyncGenerator<string> {
      let full = "";
      try {
        for await (const delta of stream) {
          full += delta;
          yield delta;
        }
        const clean = full.trim() || fallback;
        resolveText(clean);
        // gpt-oss can spend the token budget on reasoning and emit no content.
        if (!full.trim() && fallback) yield fallback;
      } catch (err) {
        const clean = full.trim() || fallback;
        resolveText(clean);
        if (!full.trim() && fallback) yield fallback;
        if (!fallback) throw err;
      }
    }

    this.traceLog("LLM_START", node.id);
    yield {
      type: "speak",
      nodeId: node.id,
      textStream: collectTokens(),
      interruptible: options.interruptible,
    };

    const text = await textDone;
    const spoken = [prefix, text].filter(Boolean).join(" ").trim();
    if (spoken) {
      this.traceLog("LLM_RESPONSE", node.id, spoken.slice(0, 120));
      this.traceLog("TTS_START", node.id, spoken.slice(0, 120));
      this.history.push({ role: "assistant", content: spoken });
      this.lastSpokenNodeId = node.id;
    }
  }

  private async prepareSpeech(
    node: FlowNode,
  ): Promise<
    | { kind: "static"; text: string }
    | { kind: "generated"; stream: AsyncIterable<string>; fallback: string; prefix?: string }
    | null
  > {
    const instruction = node.instruction;
    const raw = String(instruction?.text ?? "").trim();
    const prefixRaw = String(instruction?.prefix ?? "").trim();
    if (/^NO_RESPONSE_NEEDED$/i.test(raw) && !prefixRaw) return null;

    const mode = responseModeFromInstruction(instruction?.type);
    this.traceLog("NODE_MODE", node.id, mode.toUpperCase());

    if (mode === "static") {
      if (!raw) return null;
      await this.awaitValuesThisLineReads(raw);
      const spoken = interpolateStaticSpeech(raw, this.variables);
      if (!spoken) return null;
      return { kind: "static", text: spoken };
    }

    // The flow-authored `instruction.prefix` stays disabled.
    const prefix = "";
    if (!raw) return null;

    const interpolated = interpolateForSpeech(raw, this.variables);

    const messages = this.buildSpeechMessages(node, raw);
    // The fallback must not say a sentence whose value is missing either.
    const speakable = this.speakablePrompt(raw);
    const speakableInterpolated = interpolateForSpeech(speakable.raw, this.variables);
    // This line has now been told about any correction that did not come through.
    const correctionNoted = this.rejectedCorrections.length > 0 || this.unusableAnswers.length > 0;
    this.rejectedCorrections = [];
    this.unusableAnswers = [];
    // With the read-back line taken out, what is left is the builder's notes on it — ask instead.
    const fallback = speakable.askMissing ?? spokenFallback(splitPromptScript(speakableInterpolated));
    const model = nodeModel(node, this.compiled, this.fallbackModel);
    this.traceLog(
      "NODE_TASK",
      node.id,
      (node.name ?? interpolated).replace(/\s+/g, " ").slice(0, 80),
    );

    const latestUser = this.history.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const spec = this.speculativeSpeech.get(node.id);
    if (spec) {
      // A line pre-generated before this turn's values landed knows nothing of a failed correction.
      if (!correctionNoted && partialMatchesFinal(spec.partial, latestUser)) {
        this.speculativeSpeech.delete(node.id);
        this.turnTrace?.mark("speculative_speech_hit");
        return {
          kind: "generated",
          stream: guardPrematureWrapUpStream(
            timedAdoptedRun(spec, this.turnTrace),
            fallback,
            node.type === "end",
          ),
          fallback,
        };
      }
      spec.ctrl.abort();
      this.speculativeSpeech.delete(node.id);
    }

    if (this.llm.generateStream) {
      try {
        return {
          kind: "generated",
          stream: guardPrematureWrapUpStream(
            this.llm.generateStream(messages, { model }),
            fallback,
            node.type === "end",
          ),
          fallback,
          ...(prefix ? { prefix } : {}),
        };
      } catch (err) {
        this.log(`stream setup failed on "${node.id}": ${errMessage(err)}`);
      }
    }

    try {
      const text = await this.llm.generate(messages, { model });
      const clean = replacePrematureWrapUp(text.trim() || fallback, fallback);
      const constrained = constrainGeneratedSpeech(clean, fallback, interpolated, node.name ?? "");
      if (constrained.offTopic) {
        this.traceLog("SPEECH_OFF_TOPIC", node.id, constrained.text.slice(0, 120));
      }
      const spoken = [prefix, constrained.text].filter(Boolean).join(" ").trim();
      return spoken ? { kind: "static", text: spoken } : null;
    } catch (err) {
      this.log(`generation failed on "${node.id}": ${errMessage(err)}`);
      if (!fallback && !prefix) throw err;
      const joined = [prefix, fallback].filter(Boolean).join(" ").trim();
      return joined ? { kind: "static", text: joined } : null;
    }
  }

  /**
   * The opening of every spoken reply's system message: the same bytes on every turn of the call,
   * which is what lets the provider serve it from its prompt cache (see `buildSpeechMessages`).
   */
  private callWideSpeechSystem(): string[] {
    const system: string[] = [];
    const persona = this.compiled.globalPrompt.trim();
    if (persona) {
      system.push(
        "Who you are and the overall call — background for tone and personality only. It never adds questions, confirmations or steps; when it conflicts with THIS node's task, the node's task wins:\n" +
          persona,
      );
    }
    if (this.languageLock) system.push(this.languageLock);
    return system;
  }

  /**
   * Open the speech model's connection and cache this call's prompt prefix, once per call, so
   * the first generated reply does not pay for both.
   *
   * A flow that opens with scripted lines makes its first model call several turns in, from a
   * cold start: a new connection and a prefix the provider has not cached yet. Measured on
   * gpt-4.1-mini with a prompt this size: ~1.45 s to the first word uncached, ~1.25 s cached.
   * Sent while the greeting plays, for every model a generated line in this flow uses. Costs one
   * prefix's input tokens per model per call. WEBEE_NATIVE_LLM_WARMUP=off turns it off.
   */
  warmSpeechPrompt(): void {
    if (!this.llm.warm) return;
    const system = this.callWideSpeechSystem();
    if (system.length === 0) return;
    // `undefined` is the client's own default model — what a node naming none is answered by.
    const models = new Set<string | undefined>();
    for (const node of this.compiled.nodes.values()) {
      if (responseModeFromInstruction(node.instruction?.type) === "static") continue;
      models.add(nodeModel(node, this.compiled, this.fallbackModel));
    }
    const messages: LlmMessage[] = [{ role: "system", content: system.join("\n") }];
    for (const model of models) void this.llm.warm(messages, model ? { model } : undefined);
  }

  private buildSpeechMessages(node: FlowNode, raw: string): LlmMessage[] {
    const { raw: speakable, readbackTask } = this.speakablePrompt(raw);
    const interpolated = interpolateForSpeech(speakable, this.variables);
    const { script, directions, task } = splitPromptScript(interpolated);
    // Ordered so the longest possible PREFIX of this message is byte-identical across turns —
    // not just within a node, but across the whole call. Providers that cache repeated prompt
    // prefixes (OpenAI, Anthropic, and others) only get the win if the leading bytes actually
    // match; putting call-wide-constant content (identity, language lock) first and per-node/
    // per-turn content (turn rules, node name, known variables, script) after it means every
    // single turn of a call shares that opening block verbatim, instead of the previous order,
    // which put the most-variable content (turn rules, interpolated per node and per turn) first
    // and defeated any caching before the first line even finished.
    const system: string[] = [];
    // The whole global prompt, not its first sentence. This used to go through
    // `personaFromGlobalPrompt`, which keeps only the first sentence capped at 120 characters — on
    // a real agent with a 6,851-character persona ("warm, conversational and reassuring, never
    // robotic", "never repeat or loop questions", plus every enabled Agent Handbook line appended
    // after it), the speech model saw only "You should be polite and humble to the user with whom",
    // cut mid-sentence at a newline. That is most of why the agent sounded scripted.
    //
    // It costs no latency: measured on that agent, TTFT was 1325ms median with the fragment and
    // 1317ms with the full persona, because this block is a stable prefix long enough (1,024+
    // tokens) for automatic prompt caching to take over from the second turn — 1,408 of 1,547
    // tokens served from cache. The fragment was never long enough to cache at all.
    //
    // The precedence wording is load-bearing. A global prompt is not pure style — this one says
    // "Confirm details naturally if available", and with it visible but unranked the model
    // confirmed the email the caller had just given instead of reading back the mobile number the
    // node was for. Stated plainly that the node wins, it stayed on task.
    system.push(...this.callWideSpeechSystem());
    system.push(buildTurnRules(interpolate(speakable || raw, this.variables), node.type === "end"));
    if (node.name) {
      system.push(`Current node: ${node.name}. Stay on this node only.`);
    }
    const notes = String(node.instruction?.notes ?? "").trim();
    if (notes) {
      system.push(`Notes (do not read aloud):\n${notes}`);
    }
    const spokenPrefix = interpolateStaticSpeech(String(node.instruction?.prefix ?? ""), this.variables);
    if (spokenPrefix) {
      system.push(`Already spoken this turn (do not repeat):\n${spokenPrefix}`);
    }
    const extra = node as unknown as { subagent_tools?: unknown; knowledge_base_ids?: unknown };
    const subTools = Array.isArray(extra.subagent_tools)
      ? extra.subagent_tools.map((t) => String(t).trim()).filter(Boolean)
      : [];
    const kbIds = Array.isArray(extra.knowledge_base_ids)
      ? extra.knowledge_base_ids.map((t) => String(t).trim()).filter(Boolean)
      : [];
    if (subTools.length) {
      system.push(`Subagent tool scope (do not invent others): ${subTools.join(", ")}.`);
    }
    if (kbIds.length) {
      system.push(
        `Knowledge bases in scope: ${kbIds.join(", ")}. Do not invent facts outside these.`,
      );
    }
    const known = [...this.capturedNames]
      .map((key) => {
        const value = this.variables[key];
        if (value === undefined || value === null || !String(value).trim()) return "";
        return `${key}=${String(value)}`;
      })
      .filter(Boolean);
    if (known.length) {
      system.push(`Collected this call (use these, do not re-ask): ${known.join("; ")}`);
    }
    // Retell parity: a referenced variable with no value is something to ASK
    // for, not something to state. Without this the speech path stripped
    // {{email}} and the model saw "Your email is , is that right?" with no
    // sign anything was missing.
    const missingRule = missingVariablesRule(missingVariableNames(raw, this.variables));
    if (missingRule) system.push(missingRule);
    const lead = leadFieldsForTurn(raw, this.variables);
    if (lead.length) {
      system.push(
        `Lead fields this turn may read: ${lead.map(([k, v]) => `${k}=${v}`).join("; ")}`,
      );
    }
    if (script.trim()) {
      system.push(`Script:\n${script}`);
    }
    if (task.trim()) {
      system.push(`Task (do not read aloud):\n${task}`);
    }
    if (directions.length) {
      system.push(`Style (do not read aloud): ${directions.join("; ")}`);
    }
    if (readbackTask) {
      system.push(`Task (do not read aloud):\n${readbackTask}`);
    }
    if (!script.trim() && !task.trim() && !readbackTask) {
      system.push(`Task: ${interpolated}`);
    }
    // Repeated as the very last instruction, after the script itself: a smaller/faster model
    // (e.g. Cerebras) gives more weight to what it read most recently, and this rule sitting
    // several lines above a broken-looking "Script:" line ("...as, is that correct?") wasn't
    // enough to stop the model literally saying a placeholder to patch the gap it saw. Real
    // failure on a live call: "I have your last name as ___, is that correct?"
    // Restated near the end because the full persona now sits above everything else and a model
    // weighs what it read last most heavily. Deliberately placed BEFORE the missing-variable
    // reminder, not after it: that one guards a real live failure ("I have your last name as ___,
    // is that correct?") and only works as the very last thing the model reads.
    system.push(
      "Reminder: do exactly what THIS node's task asks. Nothing in the background block above overrides it.",
    );
    if (missingRule) system.push(`Reminder: ${missingRule}`);
    // Recent turns, not just the caller's last line. With only that line the model generated every
    // reply in isolation — it could not see that it had opened its previous three replies with
    // "Thank you, Arjo.", so the rule against repeating itself had nothing to act on, and every
    // turn came out the same shape. How many is engine config (`speechHistoryMessages`); three
    // exchanges proved too few — callers were asked again for what they'd said a few steps back. Sits after the cached prefix, so it adds only a
    // few uncached tokens per turn.
    const recent = this.history.slice(-speechHistoryMessages());
    // The node's task again, AFTER the history. With the whole persona above and a few turns of
    // conversation below, the model sometimes picked "the obvious next qualification question"
    // over the node's own: on a live call the vacant-or-rented node asked "Is it freehold or
    // leasehold?" (1 in 10 / 1 in 20 offline at the same point), and every later transition
    // then routed on an answer to a question the node never asked. Restated here, it held 20/20.
    // A separate trailing message, so the cached system prefix above is untouched.
    const tail: string[] = [
      "Your next line carries out only THIS node's task — no other question, and no step from elsewhere in the call:\n" +
        [script.trim() || task.trim() || interpolated.trim(), readbackTask].filter(Boolean).join("\n"),
    ];
    if (node.id === this.lastSpokenNodeId) {
      // Staying on a node the caller already heard (routing miss or self-loop). Without this the
      // model treated the caller's reply as the end of the topic and invented the next question
      // itself — five turns in a row on a live call (vacant? condition? timeframe? owner?) while
      // the node's own question went unanswered and no edge could ever match.
      tail.push(
        "The caller has already heard this node's line, and their reply did not complete its task. If they asked something, answer it briefly. Then bring them back to what THIS node's task still needs, in fresh words. Do not ask about anything else and do not move the call on.",
      );
    }
    if (this.unusableAnswers.length > 0) {
      const names = this.unusableAnswers.map(humaniseVariableName).join(", ");
      tail.push(
        `What the caller just gave as their ${names} did not come through as a valid value, so nothing was saved. ` +
          `Do not read it back or treat it as confirmed. Say you did not quite catch it and ask for it again, slowly.`,
      );
    }
    if (this.rejectedCorrections.length > 0) {
      const names = this.rejectedCorrections.map(humaniseVariableName).join(", ");
      tail.push(
        `The caller has just tried to correct their ${names}, but it was not heard clearly enough to use. ` +
          `Do not read the old ${names} back as correct. Say you did not quite catch it and ask them to spell it ` +
          "slowly, one letter or digit at a time.",
      );
    }
    if (this.pendingDetailAsk?.nodeId === node.id) {
      const missing = this.pendingDetailAsk.missing;
      const have = [...this.capturedNames].filter(
        (k) => !missing.includes(k) && String(this.variables[k] ?? "").trim(),
      );
      tail.push(
        `Still needed from the caller: ${this.pendingDetailAsk.missing.map(humaniseVariableName).join(", ")}. ` +
          "Ask only for these, briefly and naturally" +
          (have.length ? ` — you already have ${have.map(humaniseVariableName).join(", ")}, so do not ask for those again` : "") +
          ".",
      );
    }
    if (missingRule) tail.push(`Reminder: ${missingRule}`);
    return [
      { role: "system", content: system.join("\n") },
      ...recent,
      { role: "system", content: tail.join("\n") },
    ];
  }

  /** Blocking speech resolution for transfer prompts and other one-shot paths. */
  private async resolveSpeech(node: FlowNode): Promise<string> {
    const speech = await this.prepareSpeech(node);
    if (!speech) return "";
    if (speech.kind === "static") return speech.text;

    let full = "";
    try {
      for await (const delta of speech.stream) full += delta;
      return full.trim() || speech.fallback;
    } catch (err) {
      this.log(`generation failed on node "${node.id}": ${errMessage(err)}`);
      return speech.fallback;
    }
  }

  /**
   * Fill a webhook tool's declared parameters from the conversation.
   *
   * Retell lets the model choose tool arguments; reusing the extraction path gives
   * the same effect without a second prompt format to maintain.
   */
  private async buildToolArgs(
    node: FunctionNode,
    registered?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const schema = (node.parameters ?? registered?.parameters) as
      | { properties?: Record<string, { type?: string; description?: string; enum?: string[] }> }
      | undefined;
    const properties = schema?.properties;
    if (!properties || Object.keys(properties).length === 0) return {};

    const fields = Object.entries(properties).map(([name, spec]) => ({
      name,
      description: spec?.description ?? "",
      type: spec?.type ?? "string",
      choices: spec?.enum,
    }));

    const fromVars = this.toolArgsFromVariables(fields.map((f) => f.name));
    const instruction = String(node.instruction?.text ?? "").trim();
    // Without today's date the model resolves "tomorrow" — or invents a day when none was named —
    // against its own idea of today, usually in the past, and the tool searched dead dates.
    const today = lookupRuntimeValue(this.variables, "current_date");
    const context = [
      instruction ? interpolateForSpeech(instruction, this.variables) : "",
      today ? `Today is ${today}.` : "",
    ].filter(Boolean).join("\n");
    const messages = context
      ? [...this.history, { role: "system" as const, content: context }]
      : this.history;
    // A structured pull-these-fields-out task, like turn extraction: the classifier models, not the
    // node's speech model (gpt-4.1 took 1.5–4 s here on every function step).
    const extraction = this.llm
      .extract(messages, fields, {
        model: this.strongClassifierModel ?? this.classifierModel ?? nodeModel(node, this.compiled, this.fallbackModel),
      })
      .then((extracted) => ({ ...fromVars, ...extracted }))
      .catch((err: unknown) => {
        this.log(`tool argument extraction failed on node "${node.id}": ${errMessage(err)}`);
        return fromVars;
      });

    // When every required argument is already known from the call, do not hold the tool for the
    // model beyond a short wait. What it returns in time still wins — a caller asking for a new day
    // overrides a value captured earlier.
    const required = Array.isArray((schema as { required?: unknown })?.required)
      ? ((schema as { required: unknown[] }).required.map(String))
      : [];
    const haveRequired = required.length > 0 && required.every((name) => fromVars[name] !== undefined && String(fromVars[name]).trim() !== "");
    if (!haveRequired) return extraction;
    return Promise.race([
      extraction,
      new Promise<Record<string, unknown>>((r) => setTimeout(() => r(fromVars), toolArgsWaitMs())),
    ]);
  }

  private toolArgsFromVariables(names: string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const name of names) {
      const value = this.lookupToolArg(name);
      if (value !== undefined) out[name] = value;
    }
    return out;
  }

  private lookupToolArg(name: string): string | undefined {
    const direct = lookupRuntimeValue(this.variables, name);
    if (direct) return direct;
    const aliases: Record<string, string[]> = {
      requested_day: ["appointment_date", "available_date", "selected_date", "date"],
      requested_time: ["appointment_time", "available_time", "selected_time", "time"],
      start: ["matched_slot", "calendar.matched_slot", "start_time"],
      start_date: ["appointment_date", "available_date", "requested_day"],
      email: ["customer_email", "email_address"],
      name: ["customer_name", "full_name"],
      phone: ["mobile", "customer_phone", "user_number", "caller_number"],
    };
    for (const alias of aliases[name] ?? []) {
      const value = lookupRuntimeValue(this.variables, alias);
      if (value) return value;
    }
    if (name === "name") {
      const first = lookupRuntimeValue(this.variables, "first_name");
      const last = lookupRuntimeValue(this.variables, "last_name");
      if (first && last) return `${first} ${last}`;
      return first ?? last;
    }
    return undefined;
  }

  private findEndNodeId(): string | null {
    for (const node of this.compiled.nodes.values()) {
      if (node.type === "end") return node.id;
    }
    return null;
  }

  /**
   * Resolve where a transfer should go.
   *
   * `inferred` destinations name a dynamic variable; when it has not been
   * collected yet the conversation is asked for it directly, since failing the
   * transfer over a missing variable is worse than one extra model call.
   */
  private async resolveTransferDestination(node: FlowNode): Promise<string> {
    const dest = (node as { transfer_destination?: Record<string, unknown> }).transfer_destination;
    if (!dest) return "";

    if (dest.type === "inferred") {
      const key = String(dest.prompt ?? "").trim();
      if (!key) return "";
      const direct = this.variables[key];
      if (direct !== undefined && direct !== null && String(direct).trim()) {
        return String(direct).trim();
      }
      try {
        const values = await this.llm.extract(
          this.history,
          [
            {
              name: key,
              description: `The phone number to transfer this call to, in E.164 format`,
              type: "string",
            },
          ],
          { model: nodeModel(node, this.compiled, this.fallbackModel) },
        );
        return String(values[key] ?? "").trim();
      } catch {
        return "";
      }
    }

    const number = String(dest.number ?? "").trim();
    const resolved = interpolate(number, this.variables);
    const extension = String(dest.extension ?? "").trim();
    if (!resolved) return "";
    return extension ? `${resolved};ext=${interpolate(extension, this.variables)}` : resolved;
  }

  private routeContext(node: FlowNode | null): RouteContext {
    const edges = node?.edges ?? [];
    const classifier = node
      ? nodeClassifierModel(node, edges, {
          fast: this.classifierModel,
          strong: this.strongClassifierModel,
        })
      : this.classifierModel;
    return {
      history: this.history,
      variables: this.variables,
      globalPrompt: this.compiled.globalPrompt,
      currentNodeHint: node ? this.nodeHint(node) : undefined,
      classifierModel: classifier || undefined,
      flex: this.compiled.flexMode,
      englishRules: this.englishRules,
    };
  }

  private nodeHint(node: FlowNode): string {
    const raw = String(node.instruction?.text ?? "").trim();
    const brief = raw ? truncate(interpolate(raw, this.variables), 120) : node.type;
    const label = node.name ? `${node.type} (${node.name})` : node.type;
    return `${label}: ${brief}`;
  }

  private currentNode(): FlowNode | null {
    return this.currentNodeId ? (this.compiled.nodes.get(this.currentNodeId) ?? null) : null;
  }

  private awaitUserDirective(nodeId: string | null): AwaitUserDirective {
    const node = (nodeId ? this.compiled.nodes.get(nodeId) : null) ?? this.currentNode();
    const ms = this.silenceMsFor(node);
    return {
      type: "await_user",
      nodeId: node?.id ?? nodeId ?? "",
      ...(ms > 0 ? { silenceTimeoutMs: ms } : {}),
    };
  }

  private silenceMsFor(node: FlowNode | null): number {
    if (!node || node.type !== "conversation") return 0;
    const ms = (node as ConversationNode).silence_timeout_ms;
    return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  private beginSilenceMs(): number {
    const start = this.currentNode();
    const fromNode =
      start && start.type === "conversation"
        ? (start as ConversationNode).begin_after_user_silence_ms
        : undefined;
    const fromFlow = this.compiled.flow.begin_after_user_silence_ms;
    const ms = typeof fromNode === "number" && fromNode > 0 ? fromNode : fromFlow;
    return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  private resetSilenceAttempts(): void {
    this.silenceAttempts = 0;
    this.silenceNodeId = null;
  }

  private async *afterSilenceTimeout(): AsyncGenerator<VmDirective> {
    const node = this.currentNode();
    if (!node) {
      this.ended = true;
      yield { type: "end_call", nodeId: "", reason: "dead_end" };
      return;
    }
    if (this.silenceNodeId !== node.id) {
      this.silenceAttempts = 0;
      this.silenceNodeId = node.id;
    }
    this.silenceAttempts += 1;
    const retries =
      typeof (node as ConversationNode).retry_count === "number"
        ? Math.max(0, (node as ConversationNode).retry_count ?? 0)
        : 0;
    this.log(`silence timeout on "${node.id}" attempt=${this.silenceAttempts} retries=${retries}`);

    if (this.silenceAttempts <= retries) {
      if (node.type === "conversation" && String(node.instruction?.text ?? "").trim()) {
        yield* this.yieldSpeech(node);
      }
      this.awaiting = "user";
      yield this.awaitUserDirective(node.id);
      return;
    }

    const edgeRoute = await selectEdge(
      node.edges ?? [],
      {
        ...this.routeContext(node),
        silenceTimeout: true,
      },
      this.llm,
    );
    if (edgeRoute.edge?.destination_node_id) {
      this.resetSilenceAttempts();
      this.traceLog(
        "TRANSITION",
        `${node.id} → ${edgeRoute.edge.destination_node_id}`,
        `timeout: ${String(edgeRoute.edge.transition_condition?.prompt ?? "").slice(0, 80)}`,
      );
      yield* this.advance(edgeRoute.edge.destination_node_id);
      return;
    }
    const elseEdge = (node as { else_edge?: FlowEdge }).else_edge;
    if (elseEdge?.destination_node_id) {
      this.resetSilenceAttempts();
      yield* this.advance(elseEdge.destination_node_id);
      return;
    }
    this.awaiting = "user";
    yield this.awaitUserDirective(node.id);
  }

  private fail(nodeId: string, message: string): VmDirective {
    this.log(message, { nodeId });
    return { type: "error", nodeId, message };
  }

  private log(message: string, meta?: Record<string, unknown>): void {
    if (this.hooks.log) this.hooks.log(message, meta);
    else console.warn(`[graph-vm] ${message}`, meta ?? "");
  }

  private traceLog(tag: string, subject: string, detail?: string): void {
    const line = detail ? `[${tag}] ${subject} ${detail}` : `[${tag}] ${subject}`;
    console.info(line);
    this.hooks.log?.(line, { tag, subject, detail });
  }
}

function interpolateHeaders(
  headers: Record<string, string> | undefined,
  variables: Record<string, import("./types").VariableValue>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = interpolate(String(value), variables);
  }
  return out;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Convenience factory mirroring the rest of the voice modules. */
export function createConversationVm(options: VmOptions): ConversationVm {
  return new ConversationVm(options);
}
