import type { Node } from "@xyflow/react";

export interface ExtractVariableItem {
  id: string;
  name: string;
  description: string;
  type: "string" | "number" | "boolean" | "date" | "enum" | "json";
  required?: boolean;
  /**
   * Allowed values when `type` is "enum".
   *
   * The graph VM has always passed these to the extractor (`choices`), but the
   * field did not exist on this type and the editor never offered a way to set
   * them — so choosing Enum produced an extraction with no constraint at all.
   */
  choices?: string[];
}

export type NodeKind =
  | "conversation"
  | "function"
  | "call_transfer"
  | "press_digit"
  | "logic_split"
  | "agent_transfer"
  | "sms"
  | "extract_variable"
  | "code"
  | "ending"
  | "note"
  | "wa_message"
  | "wa_delay"
  | "wa_media"
  | "wa_booking"
  | "wa_start"
  | "wa_wait_reply"
  | "wa_extract_var"
  | "wa_tag"
  | "wa_template"
  | "check_documents"
  | "send_upload_link"
  | "http_request"
  | "begin"
  | "wait"
  | "subagent"
  | "mcp";

export type TransitionConditionType = "prompt" | "equation";

export type EquationOperator =
  | "=="
  | "!="
  | ">"
  | ">="
  | "<"
  | "<="
  | "contains"
  | "not_contains"
  | "exists"
  | "not_exists"
  | "matches";

export type EquationJoin = "||" | "&&";

export interface EquationClause {
  left: string;
  operator: EquationOperator;
  right?: string;
}

export interface Transition {
  id: string;
  condition: string;
  target: string | null;
  /** How the runtime evaluates this edge. Defaults to prompt (LLM/heuristics). */
  conditionType?: TransitionConditionType;
  /** If any (||) or if all (&&). Used when conditionType is equation. */
  equationJoin?: EquationJoin;
  /** Structured Retell clauses. Preferred over parsing `condition`. */
  equations?: EquationClause[];
}

export interface FlowNodeData {
  kind: NodeKind;
  label: string;
  /** Prompt / instruction text for the node */
  dialogue: string;
  /** Mark this node as the start_node_id in the exported flow */
  isStart?: boolean;
  /** For conversation start nodes — who speaks first */
  startSpeaker?: "agent" | "user";
  /** Exact (static_text), AI Generated (prompt), or Hybrid. Legacy `template` = Exact. */
  instructionType?: "prompt" | "static_text" | "template" | "hybrid";
  /** Hybrid only: spoken exactly before the LLM line. */
  speechPrefix?: string;
  /** Extra notes that must never be spoken (Exact / Hybrid nodes). */
  instructions?: string;
  /** For function nodes */
  toolId?: string;
  speakDuringExecution?: boolean;
  /** Spoken filler while the tool runs (Retell `execution_message_description`). */
  executionMessage?: string;
  waitForResult?: boolean;
  /** Display name for the tool (Retell-style) */
  toolName?: string;
  /** Description of what the tool does */
  toolDescription?: string;
  /** Cal.com per-tool API key override (defaults to workspace) */
  toolApiKey?: string;
  /** Cal.com per-tool Event Type ID override (defaults to workspace) */
  toolEventTypeId?: string;
  /** IANA timezone for this tool (defaults to workspace) */
  toolTimezone?: string;
  /** For call_transfer */
  transferNumber?: string;
  /** Static phone/SIP URI vs dynamic variable reference */
  transferMode?: "static" | "dynamic";
  /** Dynamic variable name (without braces) when transferMode === "dynamic" */
  transferDynamicVariable?: string;
  /** Cold = immediate, warm = one-way brief, agentic = two-way handoff */
  transferType?: "cold_transfer" | "warm_transfer" | "agentic_warm_transfer" | "warm_handoff";
  /** SIP signaling method for cold transfer */
  sipTransferMethod?: "sip_invite" | "sip_refer";
  /** Displayed caller ID; exported as transfer_option.show_transferee_as_caller */
  callerIdMode?: "agent" | "user";
  /** Transfer ring duration in seconds (1-120) */
  transferRingDurationSec?: number;
  /** Extension number to dial after connect */
  transferExtensionNumber?: string;
  /** Skip E.164 validation (SIP URIs etc.) */
  ignoreE164Validation?: boolean;
  /** Show transferee as caller (caller ID passthrough) */
  showTransfereeAsCaller?: boolean;
  /** Custom SIP headers (key/value) */
  customSipHeaders?: Record<string, string>;
  /** Warm/agentic handoff prompt to brief the human agent */
  warmHandoffPrompt?: string;
  /** Warm transfer private whisper prompt to the destination agent */
  privateHandoffPrompt?: string;
  /** Warm transfer IVR navigation prompt */
  ivrPrompt?: string;
  /** Disable warm-transfer human detection */
  optOutHumanDetection?: boolean;
  /** Agentic warm transfer destination agent */
  transferAgentId?: string;
  /** Agentic warm transfer destination agent version */
  transferAgentVersion?: string;
  /** Agentic warm transfer decision timeout in seconds */
  transferTimeoutSec?: number;
  /** Agentic timeout behavior */
  transferTimeoutAction?: "bridge_transfer" | "cancel_transfer";
  /** Agent-swap: keep source agent's voice on the new agent */
  agentSwapKeepCurrentVoice?: boolean;
  /** Agent-swap: keep source agent's language on the new agent */
  agentSwapKeepCurrentLanguage?: boolean;
  /** Agent-swap: which agent's post-call analysis fields to include */
  agentSwapPostCallAnalysisSetting?: "only_destination_agent" | "all";
  /** Agent-swap: which agent's webhook receives call updates */
  agentSwapWebhookSetting?: "only_source_agent" | "only_destination_agent" | "all";
  /** For press_digit */
  pauseDetectionMs?: number;
  /** For logic_split — array of branches lives in transitions */
  /** For sms */
  smsMessage?: string;
  /** For wa_media — publicly accessible URL of image/video/audio/document */
  mediaUrl?: string;
  /** For wa_media — optional caption shown below the media */
  mediaCaption?: string;
  /** For wa_booking — direct Cal.com or Calendly booking page URL (fallback when no API key) */
  bookingUrl?: string;
  /** For wa_booking — Cal.com event type ID to fetch live slots (overrides workspace default) */
  bookingEventTypeId?: string;
  /** For wa_booking — how many days ahead to look for available slots */
  bookingLookaheadDays?: number;
  /** For wa_extract_var — variable name to extract */
  extractVarName?: string;
  /** For wa_extract_var — instruction for the AI extractor */
  extractVarPrompt?: string;
  /** For wa_tag — tag label to apply to the contact */
  tagName?: string;
  /** For wa_template — body text with {variable} placeholders */
  templateBody?: string;
  /** For wa_template — name of a WATI approved template to send via WATI's template API (provider-agnostic builder; only used at deploy time when WATI is connected) */
  watiTemplateName?: string;
  /** For wa_template — ordered parameter values for the WATI template ({{1}}, {{2}}…); supports {variable} placeholders */
  watiTemplateParams?: string[];
  /** For extract_variable — legacy single-variable fields (kept for round-trip compat) */
  variableName?: string;
  variableDescription?: string;
  /** For extract_variable — multi-variable list (Retell-compatible) */
  extractVariables?: ExtractVariableItem[];
  /** For code */
  codeSource?: string;
  /** For ending */
  endingPrompt?: string;
  /** For http_request — the target URL */
  httpUrl?: string;
  /** For http_request — HTTP method */
  httpMethod?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** For http_request — request headers as JSON string */
  httpHeaders?: string;
  /** For http_request — request body as JSON string (for POST/PUT/PATCH) */
  httpBody?: string;
  /** For http_request — timeout in milliseconds */
  httpTimeoutMs?: number;
  /** For http_request — number of retries on failure */
  httpRetryCount?: number;
  /** For http_request — response field mappings: "response.field -> {{variable}}" per line */
  httpResponseMapping?: string;
  /** For http_request — tool name exposed to the LLM */
  httpToolName?: string;
  /** For http_request — tool description for the LLM */
  httpToolDescription?: string;
  /** Query string as `key={{var}}` lines (merged into the URL at export). */
  httpQuery?: string;
  /** Path params as `id={{id}}` lines (replaces `:id` or `{id}` in the URL). */
  httpPathParams?: string;
  httpAuthType?: "none" | "bearer" | "header";
  /** Header value or bearer token template. Prefer {{secret}} placeholders — do not paste live keys. */
  httpAuthValue?: string;
  httpAuthHeaderName?: string;
  /** Dedicated Begin node */
  beginSilenceMs?: number;
  /** Wait node */
  waitMode?: "user" | "silence";
  waitTimeoutMs?: number;
  waitMaxMs?: number;
  waitRetryCount?: number;
  /** Subagent — reusable tool names / KB ids for this node only */
  subagentToolIds?: string;
  subagentKbIds?: string;
  subagentModel?: string;
  /** MCP node */
  mcpServerUrl?: string;
  mcpHeaders?: string;
  mcpToolName?: string;
  mcpTimeoutMs?: number;
  /** Press digit */
  digitTimeoutMs?: number;
  digitRetryCount?: number;
  /** Outgoing transitions */
  transitions: Transition[];
  /** Dashboard `is_global` — allow other nodes to jump here without an explicit edge. */
  isGlobalNode?: boolean;
  /** Per-node global_node_setting overrides (voice speed, eagerness, interruption, LLM, etc.) */
  globalNodeSetting?: Record<string, unknown>;
  /**
   * Set when an imported node's type has no builder kind. The node is shown as-is and exported
   * back with its original type and fields instead of being rewritten as a conversation node.
   */
  unsupportedType?: string;
  /** Raw node object from imported JSON — round-tripped on export so dashboard-only fields survive. */
  raw?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface BuilderSettings {
  agentName: string;
  companyName?: string;
  /** The agent's own details ({{business_name}}…), used on every call unless the call passes its own. */
  defaultVariables?: import("./default-variables.shared").AgentDefaultVariable[];
  globalPrompt: string;
  beginMessage: string;
  model: string;
  voiceId: string;
  language: string;
  /** BCP-47 codes selected in the language picker. "multi" = Flex Mode.
   *  Single item → sent as string; multiple items → sent as array (multilingual). */
  speechLanguages?: string[];
  /**
   * IANA timezone for this agent ("America/New_York"). Drives {{current_date}} / {{current_time}},
   * calendar tools and test calls. Unset keeps the legacy default, Europe/London.
   */
  timezone?: string;
  /**
   * Calling code (digits, no "+") used to turn a national number such as "07412 345678" into E.164.
   * Unset keeps the legacy default, 44.
   */
  phoneCountryCode?: string;
  temperature: number;
  /** webhook + misc agent options to round-trip into the exported agent JSON */
  webhookUrl?: string;
  /** Transition flexibility: 'flex' or 'strict' */
  transitionFlexibility?: "flex" | "strict";
  /** start speaker for the whole flow */
  startSpeaker?: "agent" | "user";
  beginAfterUserSilenceMs?: number;
  /** Stable IDs so re-imports update the same agent/flow */
  conversationFlowId?: string;
  agentId?: string;
  /** The agent name at the time it was last deployed. A name change triggers a new agent creation. */
  deployedAgentName?: string;
  /** Agent Handbook config toggles */
  handbookEchoVerification?: boolean;
  handbookSpeechNormalization?: boolean;
  handbookDefaultPersonality?: boolean;
  handbookScopeBoundaries?: boolean;
  handbookNaturalFillerWords?: boolean;
  handbookNatoPhoneticAlphabet?: boolean;
  handbookHighEmpathy?: boolean;
  handbookAiDisclosure?: boolean;
  handbookSmartMatching?: boolean;
  /** Voice / call tuning */
  voiceSpeed?: number;
  voiceTemperature?: number;
  volume?: number;
  responsiveness?: number;
  voiceEmotion?:
    | "calm"
    | "sympathetic"
    | "happy"
    | "sad"
    | "angry"
    | "fearful"
    | "surprised"
    | "none";
  interruptionSensitivity?: number;
  enableBackchannel?: boolean;
  backchannelFrequency?: number;
  backchannelWords?: string[];
  reminderTriggerMs?: number;
  reminderMaxCount?: number;
  ambientSound?:
    | "none"
    | "coffee-shop"
    | "convention-hall"
    | "summer-outdoor"
    | "mountain-outdoor"
    | "static-noise"
    | "call-center";
  ambientSoundVolume?: number;
  boostedKeywords?: string[];
  /**
   * Per-word pronunciation overrides. "ipa"/"cmu" are real phonemes (Retell, and WEBEE Native on
   * Fish/Cartesia); "respell" is plain "sounds like" text, which only WEBEE Native can use.
   */
  pronunciationDictionary?: { word: string; alphabet: "ipa" | "cmu" | "respell"; phoneme: string }[];
  endCallAfterSilenceMs?: number;
  beginMessageDelayMs?: number;
  sttMode?: "fast" | "accurate" | "custom";
  vocabSpecialization?: "general" | "medical";
  allowUserDtmf?: boolean;
  allowDtmfInterruption?: boolean;
  denoisingMode?: "no-denoise" | "noise-cancellation" | "noise-and-background-speech-cancellation";
  maxCallDurationMs?: number;
  ringDurationMs?: number;
  /**
   * What to do when an outbound call is answered by a voicemail greeting. "none" (default) keeps
   * talking as before. Maps to Retell's `voicemail_option`; WEBEE Native acts on it live.
   */
  voicemailAction?: "none" | "hangup" | "leave_message";
  /** Spoken after the greeting when `voicemailAction` is "leave_message". */
  voicemailMessage?: string;
  /** Only the first N ms of a call are checked for an answering machine (5000–180000). */
  voicemailDetectionTimeoutMs?: number;
  enableDynamicVoiceSpeed?: boolean;
  enableDynamicResponsiveness?: boolean;
  normalizeForSpeech?: boolean;
  /** HyperStream (OpenAI Realtime) turn-detection mode */
  hyperstreamTurnDetection?: "server_vad" | "semantic_vad";
  /** Server VAD: voice-activity threshold 0–1 (default 0.5) */
  hyperstreamVadThreshold?: number;
  /** Server VAD: silence duration ms before end-of-speech (default 200) */
  hyperstreamSilenceDurationMs?: number;
  /** Server VAD: audio prefix padding ms (default 200) */
  hyperstreamPrefixPaddingMs?: number;
  /** Semantic VAD: how eagerly the model responds (default "auto") */
  hyperstreamEagerness?: "auto" | "low" | "medium" | "high";
  /** Input noise reduction mode for HyperStream */
  hyperstreamNoiseReduction?: "none" | "near_field" | "far_field";
  /** Max response output tokens for HyperStream (undefined = unlimited) */
  hyperstreamMaxTokens?: number;
  /** Transcription model for HyperStream input (default: "whisper-1") */
  hyperstreamTranscriptionModel?: "whisper-1" | "gpt-4o-transcribe" | "gpt-4o-mini-transcribe";
  /**
   * Per-agent booking / calendar override. When `enabled` is false, booking
   * tools are NOT auto-attached on deploy even if Cal.com is connected at the
   * workspace level. `eventTypeId` overrides the workspace default for this
   * specific agent. `instructions` is appended to the agent's global prompt
   * on deploy so the LLM knows your booking rules.
   */
  booking?: {
    enabled?: boolean;
    instructions?: string;
    eventTypeId?: string;
    /**
     * Per-agent working hours override (IANA-tz-naive HH:MM ranges per weekday).
     * When set, these are appended to booking instructions so the LLM only
     * offers slots within them. Falls back to workspace working_hours when unset.
     */
    workingHours?: {
      mon?: Array<[string, string]>;
      tue?: Array<[string, string]>;
      wed?: Array<[string, string]>;
      thu?: Array<[string, string]>;
      fri?: Array<[string, string]>;
      sat?: Array<[string, string]>;
      sun?: Array<[string, string]>;
    };
  };
  /** Raw agent JSON (without conversationFlow) round-tripped from import. */
  rawAgent?: Record<string, unknown>;
  /** Raw conversationFlow object (without nodes) round-tripped from import. */
  rawConversationFlow?: Record<string, unknown>;
  /** conversationFlow.tools — custom/local webhooks keyed by tool_id. */
  flowTools?: Array<Record<string, unknown>>;
  /**
   * Channel type — controls which nodes and settings panels are shown.
   * "voice" (default) shows the full voice builder.
   * "whatsapp" shows WhatsApp-specific nodes and hides voice-only nodes/settings.
   */
  channelType?: "voice" | "whatsapp";
  /**
   * WhatsApp execution mode — controls how the runtime processes the flow.
   * "structured"      — strict node-by-node with keyword transitions (default).
   * "ai_assisted"     — AI evaluates transitions and extracts variables.
   * "fully_autonomous"— AI sees full flow context, drives response + routing.
   */
  waExecutionMode?: "structured" | "ai_assisted" | "fully_autonomous";
  /**
   * Intended deployment type — controls which builder sections are visible.
   * Set here in the builder and mirrored as dashboardAgentType on Go Live.
   */
  agentType?: "lead_generation" | "receptionist" | "client_qualification" | "custom";
  /**
   * Voice infrastructure provider. Defaults to "RETELL" for all new agents.
   * "OPENAI_REALTIME" routes through the in-house OpenAI Realtime microservice.
   *
   * @deprecated Prefer deploymentMode. This field is preserved for backward
   * compatibility with existing agents and is read by resolveDeploymentMode()
   * as a legacy fallback. Never remove or rename it.
   */
  voiceProvider?: "RETELL" | "OPENAI_REALTIME";
  /**
   * New unified deployment mode. When set, takes precedence over voiceProvider.
   * All existing agents will have this resolved to "RETELL" by the adapter even
   * if the field is absent (adapter fallback logic handles this).
   * Set by the Builder when the user explicitly chooses a runtime.
   */
  deploymentMode?:
    | "RETELL"
    | "OPENAI_NATIVE"
    | "ELEVENLABS_NATIVE"
    /** In-house cascade: streaming STT -> conversation graph VM -> Fish Audio TTS. */
    | "WEBEE_NATIVE"
    | "CLAUDE_NATIVE"
    | "GEMINI_NATIVE";
  /**
   * VoxStream (ElevenLabs) raw voice ID (only used when deploymentMode === "ELEVENLABS_NATIVE").
   * This is the raw ElevenLabs UUID, NOT the Retell "11labs-" prefixed format.
   */
  elevenLabsVoiceId?: string;
  /**
   * Human-readable display name for the selected ElevenLabs voice (e.g. "Rachel").
   * Stored alongside elevenLabsVoiceId when the user picks a voice from search.
   */
  elevenLabsVoiceName?: string;
  /**
   * ElevenLabs Conversational AI agent ID created via the API on deploy.
   * Stored so subsequent saves update the same agent instead of creating a new one.
   */
  deployedElevenLabsAgentId?: string;
  /**
   * OpenAI voice choice — used in two places with two DIFFERENT real OpenAI voice catalogs, since
   * an agent is only ever in one of these modes at a time and both read/write this one field:
   *   - OpenAI Realtime (deploymentMode === "OPENAI_NATIVE" && voiceOutputProvider === "openai"):
   *     alloy/ash/ballad/coral/echo/shimmer/sage/verse/marine.
   *   - WEBEE Native cascade engine, webeeTtsProvider === "openai" (`lockCallVoiceProfile` in
   *     call-voice-profile.shared.ts, validated against `OPENAI_TTS_VOICES`): alloy/ash/ballad/
   *     coral/echo/fable/onyx/nova/sage/shimmer/verse (no "marine" — /v1/audio/speech doesn't
   *     offer it). The type below is the union of both catalogs, not a claim that either mode
   *     accepts all of them.
   */
  openaiVoice?:
    | "alloy"
    | "ash"
    | "ballad"
    | "coral"
    | "echo"
    | "shimmer"
    | "sage"
    | "verse"
    | "marine"
    | "fable"
    | "onyx"
    | "nova";
  /** OpenAI Realtime reasoning effort level (only used when deploymentMode === "OPENAI_NATIVE") */
  openaiReasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  /**
   * Voice output provider for OPENAI_NATIVE mode.
   * "openai"      → use OpenAI Realtime built-in voice (default; existing behaviour untouched)
   * "elevenlabs"  → Whisper STT → GPT text LLM → ElevenLabs TTS pipeline
   */
  voiceOutputProvider?: "openai" | "elevenlabs";
  /**
   * ElevenLabs voice ID when voiceOutputProvider === "elevenlabs".
   * This is the raw ElevenLabs UUID, e.g. "21m00Tcm4TlvDq8ikWAM".
   */
  voiceOutputId?: string;
  /** Human-readable display name for the selected EL voice (e.g. "Rachel"). */
  voiceOutputName?: string;
  /**
   * Fish Audio model id used as `reference_id` when deploymentMode ===
   * "WEBEE_NATIVE". Kept apart from `voiceId` (an OmniVoice id like
   * "11labs-Adrian") so switching engines does not overwrite either one.
   */
  webeeVoiceId?: string;
  /** Display name of the selected Fish Audio voice. */
  webeeVoiceName?: string;
  /** True when the selected Fish voice is a workspace clone (not a library voice). */
  webeeVoiceOwned?: boolean;
  /**
   * STT for WEBEE_NATIVE.
   * "fish"     — Fish realtime ASR (default)
   * "deepgram" — Deepgram (Nova-3 by default, or Flux — see `deepgramSttModel`)
   * "openai"   — Whisper. Batch, not streaming: the transcription lands after end-of-speech, so it
   *              costs more turn latency than the other two.
   */
  webeeSttProvider?: "fish" | "deepgram" | "assemblyai" | "cartesia" | "openai";
  /**
   * TTS for WEBEE_NATIVE.
   * "fish"     — Fish Audio (default; native sample rate and input streaming)
   * "openai"   — OpenAI speech. Fixed 24 kHz, resampled for telephony, and synthesised clause by
   *              clause because the endpoint needs complete text.
   * "cartesia" — Cartesia Sonic. Native sample rate and input streaming via `context_id`.
   */
  webeeTtsProvider?: "fish" | "openai" | "cartesia";
  /** Cartesia voice id (a UUID from the Cartesia voice library), used when webeeTtsProvider === "cartesia". */
  cartesiaVoice?: string;
  /** Display name of `cartesiaVoice`, saved by the voice picker (calls only use the id). */
  cartesiaVoiceName?: string;
  /** OpenAI speech model (defaults to gpt-4o-mini-tts). OpenAI only — Cartesia has its own field. */
  webeeTtsModel?: string;
  /** Cartesia Sonic model (see CARTESIA_TTS_MODELS; defaults to sonic-3.6). */
  cartesiaTtsModel?: string;
  /** Cartesia STT model when webeeSttProvider === "cartesia" (ink-2 default, ink-whisper). */
  cartesiaSttModel?: string;
  /** Deepgram STT model when webeeSttProvider === "deepgram" (nova-3 default, flux-general-en, …). */
  deepgramSttModel?: string;
  /** Deepgram Nova `endpointing` in ms (default 300). */
  deepgramEndpointingMs?: number;
  /** Delivery direction for the gpt-4o voices, e.g. "Warm, unhurried, British English." */
  webeeTtsInstructions?: string;
  /**
   * Graph / speech LLM provider for WEBEE_NATIVE. OpenAI is the default so a
   * Cerebras quota miss cannot freeze the call.
   */
  webeeLlmProvider?: "openai" | "cerebras";
  /** Speech model id for the selected provider (e.g. gpt-4o-mini, gpt-oss-120b). */
  webeeSpeechModel?: string;
  /**
   * How WEBEE Native routes turns the quick rules cannot decide. "separate" (default): a classifier
   * call, then the reply. "combined": one call picks the step and writes the reply.
   */
  webeeRoutingMode?: "separate" | "combined";
  /**
   * OpenAI Realtime model ID (only used when deploymentMode === "OPENAI_NATIVE").
   * Defaults to "gpt-4o-realtime-preview" when unset.
   * Valid values: "gpt-4o-realtime-preview" | "gpt-4o-mini-realtime-preview"
   */
  openaiRealtimeModel?: string;
  /**
   * Maximum number of call attempts per data record per calendar day.
   * Only enforced when the agent is live (has deployedRetellAgentId).
   */
  maxDailyAttempts?: number;
  /** Retell Knowledge Base IDs attached to this agent (injected into conversation_flow on deploy). */
  knowledgeBaseIds?: string[];
  /** KB retrieval tuning — only used for Retell mode. */
  kbConfig?: {
    topK?: number;
    filterScore?: number;
    instruction?: string;
  };
  /**
   * Local KB document list — displayed in the UI for both modes.
   * For Retell: mirrors what's in the Retell KB (retellKbId + retellSourceId track the API objects).
   * For HyperStream: content is injected verbatim into the system prompt.
   */
  kbDocuments?: Array<{
    id: string;
    name: string;
    type: "text" | "url" | "file";
    content?: string;
    url?: string;
    fileName?: string;
    retellKbId?: string;
    retellSourceId?: string;
    addedAt?: string;
  }>;
  /**
   * Lead Generation module config. Only used when agentType === "lead_generation".
   * Variable mappings, campaign name, and intelligence toggles live here.
   */
  leadGen?: {
    campaignName?: string;
    campaignId?: string;
    /** Maps {{placeholder}} → data_records column name (pre-call injection) */
    variableMappings?: Record<string, string>;
    /**
     * Post-call variable mapping: custom variable name → lead field to write.
     * e.g. { "company_name": "meta.company_name", "budget": "meta.budget" }
     */
    postCallMappings?: Record<string, string>;
    /**
     * Custom scoring rules — each adds points to lead_score when the
     * post-call variable has a truthy value.
     */
    customScoringRules?: Array<{ variable: string; points: number }>;
    autoUpdateLead?: boolean;
    writeCampaignMetrics?: boolean;
    trackInterestLevel?: boolean;
    trackBuyingIntent?: boolean;
    trackLeadScore?: boolean;
    trackObjections?: boolean;
    trackNextAction?: boolean;
    trackMeetingRequested?: boolean;
    trackCallbackRequested?: boolean;
    trackDecisionMaker?: boolean;
    [key: string]: unknown;
  };
  /**
   * Client Qualification module config. Only used when agentType === "client_qualification".
   */
  qualify?: {
    leadSource?: "data_section" | "leads_section";
    /**
     * Pre-call mapping: {{placeholder}} → leads table field (when leadSource = leads_section).
     * e.g. { "full_name": "full_name", "company": "company_name" }
     */
    preCallMappings?: Record<string, string>;
    /**
     * Post-call variable mapping: custom variable name → lead field to write.
     */
    postCallMappings?: Record<string, string>;
    /**
     * Custom scoring rules — adds to qualification_score when variable is truthy.
     */
    customScoringRules?: Array<{ variable: string; points: number }>;
    trackBudget?: boolean;
    trackDecisionMaker?: boolean;
    trackUrgency?: boolean;
    trackInterestLevel?: boolean;
    trackFollowUp?: boolean;
    trackBusinessSize?: boolean;
    trackLocation?: boolean;
    trackCurrentProvider?: boolean;
    route_positive?: string;
    route_neutral?: string;
    route_negative?: string;
    autoRoute?: boolean;
    [key: string]: unknown;
  };
  /** User-saved mini-graphs (same GraphSlice shape as copy/paste). */
  customComponents?: SavedFlowComponent[];
  /** Capped snapshots of the draft graph. */
  flowHistory?: FlowVersionSnapshot[];
  /** Live calls use this graph when present; the canvas stays the draft. */
  publishedSnapshot?: PublishedSnapshot | null;
  /** Every publish and rollback, newest last — what "Roll back" steps back through. */
  publishLog?: PublishLogEntry[];
  /** Industry, set when the agent is saved as a template (template-industries.shared.ts). */
  industry?: string;
  /** Scripted caller conversations replayed before publishing. */
  testConversations?: import("./test-conversations.shared").TestConversation[];
}

export interface PublishLogEntry {
  version: number;
  at: string;
  /** Set when this entry is a rollback: the version that was live before it. */
  rolledBackFrom?: number;
}

export interface BuilderVariable {
  name: string;
  description: string;
  /** post_call_analysis_data type. Defaults to string. */
  type?: "string" | "number" | "boolean" | "enum" | "system-presets";
  /** UI legacy field; exported as a single example when present. */
  defaultValue: string;
  examples?: string[];
}

/** Canvas node. Same shape persisted in `agents.flow_data.nodes`. */
export type FlowNode = Node<FlowNodeData>;

export type FlowComponentIcon =
  | "booking"
  | "contact"
  | "handoff"
  | "wait"
  | "http"
  | "end"
  | "custom";

export interface SavedFlowComponent {
  id: string;
  label: string;
  description: string;
  channel: "voice" | "whatsapp" | "both";
  icon: FlowComponentIcon;
  slice: { nodes: FlowNode[]; edges: import("@xyflow/react").Edge[] };
  createdAt: string;
  updatedAt?: string;
}

export interface FlowVersionSnapshot {
  version: number;
  label: string;
  createdAt: string;
  /**
   * Graph + variables, gzip-compressed and base64-encoded (see flow-history.ts). History is sent
   * with every save, and uncompressed it grew past the server's request limit (HTTP 413).
   */
  gz?: string;
  /** Short hash of the graph, used to skip saving an identical version twice. */
  fingerprint?: string;
  /** Legacy uncompressed form — compacted into `gz` on load and before every save. */
  flowData?: { nodes: FlowNode[]; edges: import("@xyflow/react").Edge[] };
  variables?: BuilderVariable[];
}

export interface PublishedSnapshot {
  version: number;
  publishedAt: string;
  flowData: { nodes: FlowNode[]; edges: import("@xyflow/react").Edge[] };
  variables: BuilderVariable[];
}

export interface BuilderDebugEvent {
  id: string;
  ts: number;
  type: string;
  nodeId?: string;
  message: string;
  detail?: Record<string, unknown>;
}
