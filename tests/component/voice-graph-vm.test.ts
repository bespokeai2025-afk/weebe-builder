import { describe, expect, it } from "vitest";

import { compileFlow, interpolate } from "@/lib/voice/graph/flow";
import { selectEdge, selectGlobalNode, looksLikeGlobalInterrupt } from "@/lib/voice/graph/router";
import { ConversationVm } from "@/lib/voice/graph/vm";
import type {
  ConversationFlow,
  FlowNode,
  LlmMessage,
  VariableValue,
  VmDirective,
  VmLlm,
} from "@/lib/voice/graph/types";

// ─── Test doubles ─────────────────────────────────────────────────────────────

interface FakeLlmOverrides {
  generate?: (messages: LlmMessage[]) => string;
  classify?: (messages: LlmMessage[], choices: string[]) => number;
  extract?: (
    messages: LlmMessage[],
    fields: Array<{ name: string }>,
  ) => Record<string, VariableValue>;
}

interface FakeLlm extends VmLlm {
  calls: {
    generate: LlmMessage[][];
    classify: Array<{ messages: LlmMessage[]; choices: string[] }>;
    extract: Array<{ fields: Array<{ name: string }> }>;
  };
}

function fakeLlm(overrides: FakeLlmOverrides = {}): FakeLlm {
  const calls: FakeLlm["calls"] = { generate: [], classify: [], extract: [] };
  return {
    calls,
    async generate(messages) {
      calls.generate.push(messages);
      return overrides.generate?.(messages) ?? "a generated line";
    },
    async *generateStream(messages) {
      calls.generate.push(messages);
      yield overrides.generate?.(messages) ?? "a generated line";
    },
    async classify(messages, choices) {
      calls.classify.push({ messages, choices });
      return overrides.classify?.(messages, choices) ?? 0;
    },
    async extract(messages, fields) {
      calls.extract.push({ fields });
      return overrides.extract?.(messages, fields) ?? {};
    },
  };
}

async function drain(gen: AsyncGenerator<VmDirective>): Promise<VmDirective[]> {
  const out: VmDirective[] = [];
  for await (const d of gen) {
    out.push(d);
    // yieldSpeech waits for the consumer to drain textStream before advancing.
    if (d.type === "speak" && d.textStream) {
      for await (const _chunk of d.textStream) {
        /* discard — speech() still reports [streamed] */
      }
    }
  }
  return out;
}

/** Drain directives and consume any streamed speech for assertions. */
async function drainWithSpeech(gen: AsyncGenerator<VmDirective>): Promise<{
  directives: VmDirective[];
  speeches: string[];
}> {
  const directives: VmDirective[] = [];
  const speeches: string[] = [];
  for await (const d of gen) {
    directives.push(d);
    if (d.type !== "speak") continue;
    if (d.text) speeches.push(d.text);
    else if (d.textStream) {
      let full = "";
      for await (const chunk of d.textStream) full = full ? `${full} ${chunk}` : chunk;
      speeches.push(full.trim());
    }
  }
  return { directives, speeches };
}

const speech = (ds: VmDirective[]) =>
  ds
    .filter((d): d is Extract<VmDirective, { type: "speak" }> => d.type === "speak")
    .map((d) => d.text ?? "[streamed]");
const kinds = (ds: VmDirective[]) => ds.map((d) => d.type);

/** A `conversation` node that speaks fixed words. */
function say(id: string, text: string, edges: FlowNode["edges"] = []): FlowNode {
  return {
    id,
    type: "conversation",
    name: id,
    instruction: { type: "static_text", text },
    edges,
  };
}

function edge(
  id: string,
  to: string,
  prompt = "",
  type: "prompt" | "equation" = "prompt",
): NonNullable<FlowNode["edges"]>[number] {
  return { id, destination_node_id: to, transition_condition: { type, prompt } };
}

function flowOf(nodes: FlowNode[], extra: Partial<ConversationFlow> = {}): ConversationFlow {
  return { start_node_id: nodes[0]?.id, nodes, ...extra };
}

// ─── Flow compilation ─────────────────────────────────────────────────────────

describe("compileFlow", () => {
  it("drops nodes it cannot execute rather than guessing", () => {
    const compiled = compileFlow({
      start_node_id: "a",
      nodes: [
        say("a", "hi"),
        { id: "b", type: "wa_template" } as unknown as FlowNode,
        { type: "conversation" } as unknown as FlowNode,
        say("a", "duplicate"),
      ],
    });

    expect([...compiled.nodes.keys()]).toEqual(["a"]);
    expect(compiled.warnings.join(" ")).toMatch(/unsupported type "wa_template"/);
    expect(compiled.warnings.join(" ")).toMatch(/no id/);
    expect(compiled.warnings.join(" ")).toMatch(/duplicate node id/);
  });

  it("strips edges pointing at nodes that did not survive compilation", () => {
    const compiled = compileFlow({
      start_node_id: "a",
      nodes: [say("a", "hi", [edge("e1", "ghost", "always")])],
    });

    const dangling =
      compiled.nodes.get("a")?.always_edge ?? compiled.nodes.get("a")?.edges?.[0];
    expect(dangling?.destination_node_id).toBeUndefined();
    expect(compiled.warnings.join(" ")).toMatch(/points at missing node "ghost"/);
  });

  it("falls back to the first conversation node when start_node_id is bogus", () => {
    const compiled = compileFlow({
      start_node_id: "nope",
      nodes: [{ id: "x", type: "branch", edges: [] }, say("greet", "hello")],
    });

    expect(compiled.startNodeId).toBe("greet");
    expect(compiled.warnings.join(" ")).toMatch(/not a valid node/);
  });

  it("treats a node as global only when it carries a condition", () => {
    const compiled = compileFlow({
      start_node_id: "a",
      nodes: [
        say("a", "hi"),
        { ...say("human", "connecting you"), is_global: true },
        { ...say("bye", "bye"), global_node_setting: { condition: "caller wants to leave" } },
      ],
    });

    expect(compiled.globalNodes.map((g) => g.node.id)).toEqual(["bye"]);
  });

  it("refuses to make the start node global, which would trap the call", () => {
    const compiled = compileFlow({
      start_node_id: "a",
      nodes: [{ ...say("a", "hi"), global_node_setting: { condition: "anything" } }],
    });

    expect(compiled.globalNodes).toHaveLength(0);
    expect(compiled.warnings.join(" ")).toMatch(/cannot also be a global node/);
  });

  it("reads start_speaker from the node before the flow", () => {
    expect(compileFlow(flowOf([say("a", "hi")], { start_speaker: "user" })).startSpeaker).toBe("user");
    expect(
      compileFlow({
        start_node_id: "a",
        start_speaker: "user",
        nodes: [{ ...say("a", "hi"), start_speaker: "agent" }],
      }).startSpeaker,
    ).toBe("agent");
  });
});

describe("interpolate", () => {
  it("substitutes known variables", () => {
    expect(interpolate("Hi {{name}}, you owe {{amount}}", { name: "Ada", amount: 42 })).toBe(
      "Hi Ada, you owe 42",
    );
  });

  it("leaves unknown references visible instead of speaking a hole", () => {
    expect(interpolate("Hi {{name}}", {})).toBe("Hi {{name}}");
    expect(interpolate("Hi {{name}}", { name: "" })).toBe("Hi {{name}}");
  });
});

// ─── Routing ──────────────────────────────────────────────────────────────────

describe("selectEdge", () => {
  const ctx = { history: [], variables: {}, globalPrompt: "" };

  it("takes a lone unconditional edge without paying for a classifier call", async () => {
    const llm = fakeLlm();
    const chosen = await selectEdge([edge("e1", "next")], ctx, llm);

    expect(chosen.edge?.destination_node_id).toBe("next");
    expect(chosen.method).toBe("unconditional");
    expect(llm.calls.classify).toHaveLength(0);
  });

  it("collapses several blank-condition edges into the same destination without a classifier call", async () => {
    const llm = fakeLlm();
    // A duplicate connection drawn 2-3 times on the builder canvas — same destination, no
    // condition on any of them. Nothing for a classifier to decide between identical options.
    const chosen = await selectEdge(
      [edge("e1", "next", ""), edge("e2", "next", ""), edge("e3", "next", "")],
      ctx,
      llm,
    );

    expect(chosen.edge?.destination_node_id).toBe("next");
    expect(chosen.method).toBe("unconditional");
    expect(llm.calls.classify).toHaveLength(0);
  });

  it("still asks the classifier when blank-condition edges point at genuinely different destinations", async () => {
    const llm = fakeLlm({ classify: () => 0 });
    // A real, unresolved ambiguity — the flow author never added a condition to tell these
    // apart, so guessing one over the other would be a routing decision no one authored.
    const chosen = await selectEdge(
      [edge("e1", "a", ""), edge("e2", "b", "")],
      { history: [{ role: "user" as const, content: "something" }], variables: {}, globalPrompt: "" },
      llm,
    );

    expect(llm.calls.classify).toHaveLength(1);
    expect(chosen.edge?.destination_node_id).toBe("a");
  });

  it("ignores edges with no destination", async () => {
    const llm = fakeLlm();
    const stub = { id: "e1", transition_condition: { type: "prompt" as const, prompt: "failed" } };

    expect((await selectEdge([stub], ctx, llm)).edge).toBeNull();
  });

  it("returns null when the classifier says nothing applies", async () => {
    const llm = fakeLlm({ classify: () => -1 });

    expect((await selectEdge([edge("e1", "a", "yes"), edge("e2", "b", "no")], ctx, llm)).edge).toBeNull();
  });

  it("lets the classifier say \"none of these\" instead of forcing a pick between two wrong options", async () => {
    // Real bug: a caller cut off mid-sentence ("and you know what…") on a plain yes/no
    // confirmation node. With only "Yes its correct" / "no thats not correct" to choose from and
    // no escape hatch, the classifier used to have to pick a side on input that answers neither —
    // silently confirming something the caller never addressed.
    const llm = fakeLlm({
      classify: (_m, choices) => choices.findIndex((c) => c.startsWith("None of these")),
    });
    const confusedCtx = {
      history: [{ role: "user" as const, content: "and you know what" }],
      variables: {},
      globalPrompt: "",
    };
    const chosen = await selectEdge(
      [edge("e1", "a", "Yes its correct"), edge("e2", "b", "no thats not correct")],
      confusedCtx,
      llm,
    );

    expect(chosen.edge).toBeNull();
    expect(chosen.method).toBe("none");
  });

  it("keeps the call moving when the classifier itself fails", async () => {
    const llm: VmLlm = {
      generate: async () => "",
      classify: async () => {
        throw new Error("classifier down");
      },
      extract: async () => ({}),
    };
    const chosen = await selectEdge([edge("e1", "a", "yes"), edge("e2", "b", "")], ctx, llm);

    // The unconditional branch is the safe default, not simply the first edge.
    expect(chosen.edge?.destination_node_id).toBe("b");
  });

  it("routes obvious yes/no without a classifier call", async () => {
    const llm = fakeLlm();
    const yesCtx = {
      history: [{ role: "user" as const, content: "Yes." }],
      variables: {},
      globalPrompt: "",
    };
    const chosen = await selectEdge(
      [edge("e1", "yes-node", "user says yes or confirms"), edge("e2", "no-node", "user says no")],
      yesCtx,
      llm,
    );

    expect(chosen.edge?.destination_node_id).toBe("yes-node");
    expect(chosen.method).toBe("heuristic");
    expect(llm.calls.classify).toHaveLength(0);
  });

  it("routes equation edges without a classifier call", async () => {
    const llm = fakeLlm();
    const ctx = {
      history: [{ role: "user" as const, content: "Botox please" }],
      variables: { appointment_type: "botox" },
      globalPrompt: "",
    };
    const chosen = await selectEdge(
      [
        edge("e1", "botox-node", '{{appointment_type}} == "botox"', "equation"),
        edge("e2", "other-node", '{{appointment_type}} == "consultation"', "equation"),
      ],
      ctx,
      llm,
    );

    expect(chosen.edge?.destination_node_id).toBe("botox-node");
    expect(chosen.method).toBe("equation");
    expect(llm.calls.classify).toHaveLength(0);
  });

  it("takes a timeout edge only when the caller said nothing", async () => {
    const llm = fakeLlm();
    const silent = await selectEdge(
      [edge("e1", "timed-out", "timeout"), edge("e2", "next", "user answered")],
      { history: [], variables: {}, globalPrompt: "" },
      llm,
    );
    expect(silent.edge?.destination_node_id).toBe("timed-out");
    expect(silent.method).toBe("unconditional");
    expect(llm.calls.classify).toHaveLength(0);

    const spoken = await selectEdge(
      [edge("e1", "timed-out", "timeout"), edge("e2", "next", "")],
      { history: [{ role: "user", content: "hello" }], variables: {}, globalPrompt: "" },
      llm,
    );
    expect(spoken.edge?.destination_node_id).toBe("next");
  });

  it("routes yes to the edge that matches the question just asked", async () => {
    const llm = fakeLlm({ classify: () => -1 });
    const chosen = await selectEdge(
      [
        edge("e1", "same", "User confirms their name matches the property documents"),
        edge("e2", "diff", "User says the name on the documents is different"),
      ],
      {
        history: [
          {
            role: "assistant",
            content: "Great, is your name the same as on the property documents?",
          },
          { role: "user", content: "Yes." },
        ],
        variables: {},
        globalPrompt: "",
      },
      llm,
    );
    expect(chosen.edge?.destination_node_id).toBe("same");
    expect(llm.calls.classify).toHaveLength(0);
  });
});

describe("selectGlobalNode fast path", () => {
  it("skips the classifier for normal replies like yes or a name", async () => {
    const llm = fakeLlm();
    const globals = [{ condition: "caller asks for a human", node: { id: "human" } }];
    const ctx = {
      history: [{ role: "user" as const, content: "Yes" }],
      variables: {},
      globalPrompt: "",
    };

    expect(looksLikeGlobalInterrupt("Yes")).toBe(false);
    expect((await selectGlobalNode(globals, ctx, llm)).hit).toBeNull();
    expect(llm.calls.classify).toHaveLength(0);
  });

  it("routes human interrupt via heuristic without classifier", async () => {
    const llm = fakeLlm({
      classify: (_m, choices) => choices.findIndex((c) => c.includes("human")),
    });
    const globals = [{ condition: "caller asks for a human", node: { id: "human" } }];
    const ctx = {
      history: [{ role: "user" as const, content: "I need to speak to a human" }],
      variables: {},
      globalPrompt: "",
    };

    expect(looksLikeGlobalInterrupt("I need to speak to a human")).toBe(true);
    const hit = await selectGlobalNode(globals, ctx, llm);
    expect(hit.hit?.node.id).toBe("human");
    expect(hit.method).toBe("global_heuristic");
    expect(llm.calls.classify).toHaveLength(0);
  });
});

// ─── Conversation nodes and turn-taking ───────────────────────────────────────

describe("ConversationVm conversation flow", () => {
  it("repeats the missing-variable rule right after the script, not just once near the top", async () => {
    // Real failure on a live call (Cerebras/gpt-oss-120b as the speech model): the rule sat
    // several lines above a broken-looking "Script:\nI have your last name as , is that
    // correct?" line, and the model said "I have your last name as ___, is that correct?"
    // instead of asking. Repeating the rule as the very last system line — right after the
    // model reads the script — gives a smaller/faster model one more, more recent chance to
    // catch it.
    const llm = fakeLlm();
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: {
            type: "prompt",
            text: "I have your last name as {{last_name}} is that correct?",
          },
        },
      ]),
      llm,
      variableNames: ["last_name"],
    });

    await drain(vm.run({ type: "begin" }));
    const system = String(llm.calls.generate[0]?.[0]?.content ?? "");
    const firstIdx = system.indexOf("Never say a placeholder");
    const lastIdx = system.lastIndexOf("Never say a placeholder");
    expect(firstIdx).toBeGreaterThanOrEqual(0);
    // Appears twice: once in place, and once repeated as the trailing "Reminder:" line.
    expect(lastIdx).toBeGreaterThan(firstIdx);
    expect(system).toContain("Reminder: Not provided yet");
    // The repeated reminder is the very last line of the system message.
    const lines = system.trim().split("\n");
    expect(lines.at(-1)).toMatch(/^Reminder: Not provided yet/);
  });

  it("restates the node's task after the history, and asks to steer back when staying on a node", async () => {
    // Live call: with the persona and recent turns in view, the vacant-or-rented node asked
    // "Is it freehold or leasehold?"; then, on routing misses, the stay path invented a new
    // question each turn instead of returning to the node's own.
    const llm = fakeLlm({ classify: (_m, choices) => choices.length - 1 });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Is the property currently vacant or rented?" },
          edges: [
            { id: "e1", destination_node_id: "v", transition_condition: { type: "prompt", prompt: "if its vacant" } },
            { id: "e2", destination_node_id: "r", transition_condition: { type: "prompt", prompt: "if its rented out" } },
          ],
        },
        { id: "v", type: "end", instruction: { type: "static_text", text: "Bye." } },
        { id: "r", type: "end", instruction: { type: "static_text", text: "Bye." } },
      ]),
      llm,
    });

    await drain(vm.run({ type: "begin" }));
    const first = llm.calls.generate.at(-1)!;
    const firstTail = first.at(-1)!;
    expect(firstTail.role).toBe("system");
    expect(firstTail.content).toContain("Is the property currently vacant or rented?");
    expect(firstTail.content).not.toContain("already heard this node's line");

    await drain(vm.run({ type: "user_utterance", text: "five bedrooms" }));
    const stay = llm.calls.generate.at(-1)!;
    const stayTail = stay.at(-1)!;
    expect(stayTail.role).toBe("system");
    expect(stayTail.content).toContain("already heard this node's line");
    // The history sits between the cached system prefix and the trailing task.
    expect(stay.some((m) => m.role === "user" && m.content === "five bedrooms")).toBe(true);
  });

  it("keeps the call-wide-constant part of the system prompt as a stable, shared prefix across turns", async () => {
    // Provider-side prompt caching (OpenAI, Anthropic, etc.) only helps time-to-first-token if the
    // LEADING bytes of the prompt are byte-identical across requests. The turn-varying content
    // (per-node instructions, captured variables so far) used to come FIRST, which meant no two
    // turns of a call ever shared a matching prefix at all — every single request looked entirely
    // novel to the provider's cache, even turn 2 right after turn 1. Identity/language-lock content
    // that's genuinely constant for the whole call now leads instead, so it matches verbatim
    // regardless of which node is active or what's been captured so far.
    const llm = fakeLlm({ classify: () => 0 });
    const vm = new ConversationVm({
      flow: flowOf(
        [
          {
            id: "a",
            type: "conversation",
            instruction: { type: "prompt", text: "Ask for the caller's first name" },
            edges: [edge("e1", "b", "got a name")],
          },
          {
            id: "b",
            type: "conversation",
            instruction: { type: "prompt", text: "Ask for the caller's postcode" },
          },
        ],
        { global_prompt: "Sound like Clare, a warm and professional UK property consultant." },
      ),
      llm,
      variableNames: ["first_name"],
    });

    await drain(vm.run({ type: "begin" }));
    await drain(vm.run({ type: "user_utterance", text: "Arjo" }));

    // Two different nodes, with different captured variables in between — the worst case for
    // sharing a prefix — yet the opening identity block must still match verbatim.
    const systemA = String(llm.calls.generate[0]?.[0]?.content ?? "");
    const systemB = String(llm.calls.generate[1]?.[0]?.content ?? "");
    expect(systemA.startsWith("Who you are")).toBe(true);
    expect(systemB.startsWith("Who you are")).toBe(true);

    let sharedPrefixLen = 0;
    while (
      sharedPrefixLen < systemA.length &&
      sharedPrefixLen < systemB.length &&
      systemA[sharedPrefixLen] === systemB[sharedPrefixLen]
    ) {
      sharedPrefixLen++;
    }
    expect(systemA.slice(0, sharedPrefixLen)).toContain("Sound like Clare");
    // The shared prefix must extend past the identity block into the call-wide-constant content —
    // not just match on the word "Identity" and diverge immediately after.
    expect(sharedPrefixLen).toBeGreaterThan(40);
  });

  it("speaks the start node and hands the floor to the caller", async () => {
    const vm = new ConversationVm({ flow: flowOf([say("greet", "Hello there")]), llm: fakeLlm() });
    const out = await drain(vm.run({ type: "begin" }));

    expect(kinds(out)).toEqual(["speak", "await_user"]);
    expect(speech(out)).toEqual(["Hello there"]);
  });

  it("stays silent until spoken to when start_speaker is user", async () => {
    const vm = new ConversationVm({
      flow: flowOf([say("greet", "Hello")], { start_speaker: "user" }),
      llm: fakeLlm(),
    });

    expect(kinds(await drain(vm.run({ type: "begin" })))).toEqual(["await_user"]);
    expect(speech(await drain(vm.run({ type: "user_utterance", text: "hi?" })))).toEqual(["Hello"]);
  });

  it("speaks the start node after a first hello when start_speaker is user", async () => {
    const vm = new ConversationVm({
      flow: flowOf(
        [
          {
            ...say("greet", "Hello, this is Ada"),
            edges: [
              {
                id: "e1",
                destination_node_id: "other",
                transition_condition: { type: "prompt", prompt: "hello how are you today" },
              },
            ],
          },
          say("other", ""),
        ],
        { start_speaker: "user" },
      ),
      llm: fakeLlm(),
    });

    expect(kinds(await drain(vm.run({ type: "begin" })))).toEqual(["await_user"]);
    expect(speech(await drain(vm.run({ type: "user_utterance", text: "hello" })))).toEqual([
      "Hello, this is Ada",
    ]);
  });

  it("never sends static or template text through the LLM", async () => {
    const llm = fakeLlm({ generate: () => "SHOULD_NOT_RUN" });
    const staticVm = new ConversationVm({
      flow: flowOf([say("greet", "Thanks for calling. How can I help?")]),
      llm,
    });
    expect(speech(await drain(staticVm.run({ type: "begin" })))).toEqual([
      "Thanks for calling. How can I help?",
    ]);
    expect(llm.calls.generate).toHaveLength(0);

    const tmpl = fakeLlm({ generate: () => "SHOULD_NOT_RUN" });
    const tmplVm = new ConversationVm({
      flow: flowOf([
        {
          id: "greet",
          type: "conversation",
          instruction: {
            type: "template",
            text: "Can I just check your {{first_name}} and I will be as quick as possible",
            notes: "only ask for first name",
          },
        },
      ]),
      llm: tmpl,
      variables: { first_name: "arjav" },
    });
    expect(speech(await drain(tmplVm.run({ type: "begin" })))).toEqual([
      "Can I just check your Arjav and I will be as quick as possible",
    ]);
    expect(tmpl.calls.generate).toHaveLength(0);
  });

  it("runs a legacy hybrid node through the single prompt path, keeping the exact prefix", async () => {
    // Hybrid is no longer a runtime mode (Retell has only prompt | static).
    // A saved hybrid node must still work: the prefix is folded into the
    // prompt so the LLM says those words first, in one generated turn.
    const llm = fakeLlm({ generate: () => "Thanks, Sarah. Thursday at 2 PM is free." });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "opts",
          type: "conversation",
          instruction: {
            type: "hybrid",
            prefix: "Thanks, {{customer_name}}.",
            text: "Explain the available appointment options. Keep it under two sentences.",
          },
        },
      ]),
      llm,
      variables: { customer_name: "sarah" },
    });
    const out = await drainWithSpeech(vm.run({ type: "begin" }));
    expect(out.speeches).toEqual(["Thanks, Sarah. Thursday at 2 PM is free."]);
    expect(llm.calls.generate.length).toBeGreaterThan(0);
    const sys = llm.calls.generate[0]?.find((m) => m.role === "system")?.content ?? "";
    expect(sys).not.toContain("{{customer_name}}");
    // The exact words survive the fold, as an instruction to say them verbatim.
    expect(sys).toContain("Thanks, Sarah.");
  });

  it("resolves prompt variables before the LLM runs", async () => {
    const llm = fakeLlm({
      generate: (messages) => {
        const sys = messages.find((m) => m.role === "system")?.content ?? "";
        expect(sys).toContain("12 September");
        expect(sys).toContain("3:30 PM");
        expect(sys).not.toContain("{{appointment_date}}");
        return "We have the 12th at 3:30.";
      },
    });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "offer",
          type: "conversation",
          instruction: {
            type: "prompt",
            text: "Tell the caller their appointment is available on {{appointment_date}} at {{appointment_time}}.",
          },
        },
      ]),
      llm,
      variables: { appointment_date: "12 September", appointment_time: "3:30 PM" },
    });
    const out = await drainWithSpeech(vm.run({ type: "begin" }));
    expect(out.speeches).toEqual(["We have the 12th at 3:30."]);
  });

  it("always calls the LLM for prompt nodes even when the text looks spoken", async () => {
    const llm = fakeLlm({ generate: () => "What's your postcode?" });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Can I take your postcode?" },
        },
      ]),
      llm,
    });
    const out = await drainWithSpeech(vm.run({ type: "begin" }));
    expect(out.speeches).toEqual(["What's your postcode?"]);
    expect(llm.calls.generate.length).toBeGreaterThan(0);
  });

  it("generates dialogue for prompt instructions and passes the task to the model", async () => {
    const llm = fakeLlm({ generate: () => "Sure, I can help with that." });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask why they are calling" },
          edges: [],
        },
      ]),
      llm,
    });
    const out = await drainWithSpeech(vm.run({ type: "begin" }));

    expect(out.speeches).toEqual(["Sure, I can help with that."]);
    const system = llm.calls.generate[0][0].content;
    expect(system).toContain("Ask why they are calling");
    expect(system).toContain("ONLY the next words to speak");
  });

  it("does not dump unused CRM fields into the speech prompt", async () => {
    const llm = fakeLlm({ generate: () => "Is this a house or a flat?" });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask why they chose this property type." },
          edges: [],
        },
      ]),
      llm,
      variables: {
        first_name: "Steven",
        last_name: "Pearce",
        email: "steviepiow@gmail.com",
      },
    });
    await drainWithSpeech(vm.run({ type: "begin" }));

    const system = llm.calls.generate[0][0].content;
    expect(system).not.toContain("Steven");
    expect(system).not.toContain("Pearce");
    expect(system).not.toContain("# Known information");
    expect(system).toContain("that's all you need");
  });

  it("includes only CRM fields this turn's script actually reads", async () => {
    const llm = fakeLlm({ generate: () => "Hello Steven, is that right?" });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: {
            type: "prompt",
            text: "Ask why {{first_name}} is selling.",
          },
          edges: [],
        },
      ]),
      llm,
      variables: {
        first_name: "Steven",
        last_name: "Pearce",
        email: "steviepiow@gmail.com",
      },
    });
    await drainWithSpeech(vm.run({ type: "begin" }));

    const system = llm.calls.generate[0][0].content;
    expect(system).toContain("first_name=Steven");
    expect(system).toContain("Task (do not read aloud)");
    expect(system).not.toContain("Speak the script");
    expect(system).not.toContain("Pearce");
    expect(system).not.toContain("steviepiow");
  });

  it("prompt-mode nodes always call the LLM even when the text looks like a task", async () => {
    const llm = fakeLlm({ generate: () => "Ask the preferred title" });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: {
            type: "prompt",
            text: "Ask the preferred title\nMr, Mrs, Miss, Ms, Dr",
          },
          edges: [],
        },
      ]),
      llm,
    });
    const out = await drainWithSpeech(vm.run({ type: "begin" }));
    expect(llm.calls.generate.length).toBeGreaterThan(0);
    expect(out.speeches.join(" ")).toBe("What's your preferred title?");
  });

  it("speaks static_text Ask-task prompts verbatim because the mode is declared", async () => {
    const llm = fakeLlm({ generate: () => "SHOULD_NOT_RUN" });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "static_text", text: "Ask the preferred title" },
          edges: [],
        },
      ]),
      llm,
    });
    const out = await drainWithSpeech(vm.run({ type: "begin" }));
    expect(out.speeches.join(" ")).toBe("Ask the preferred title");
    expect(llm.calls.generate).toHaveLength(0);
  });

  it("speaks static_text nodes verbatim and generates prompt nodes", async () => {
    const llm = fakeLlm({
      generate: () => "What's your postcode?",
    });
    const staticVm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: {
            type: "static_text",
            text: "Can I take your postcode?",
            notes: "Do not ask any other questions.",
          },
          edges: [],
        },
      ]),
      llm,
    });
    const staticOut = await drainWithSpeech(staticVm.run({ type: "begin" }));
    expect(staticOut.speeches).toEqual(["Can I take your postcode?"]);
    expect(llm.calls.generate).toHaveLength(0);

    const promptVm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: {
            type: "prompt",
            text: "Ask why they are selling.",
          },
          edges: [],
        },
      ]),
      llm,
    });
    const promptOut = await drainWithSpeech(promptVm.run({ type: "begin" }));
    expect(promptOut.speeches.join(" ")).toBe("What's your postcode?");
    expect(llm.calls.generate.length).toBeGreaterThan(0);
  });

  it("speaks the node fallback when the speech model yields no content", async () => {
    const llm = fakeLlm({ generate: () => "" });
    llm.generateStream = async function* () {
      /* gpt-oss spent the budget on reasoning */
    };
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask the preferred title" },
          edges: [],
        },
      ]),
      llm,
    });
    const out = await drainWithSpeech(vm.run({ type: "begin" }));
    expect(out.speeches.join(" ")).toBe("What's your preferred title?");
    expect(out.directives.some((d) => d.type === "await_user")).toBe(true);
  });

  it("replaces a wrap-up line with a spoken question on a generic Ask node", async () => {
    const llm = fakeLlm({
      generate: () =>
        "Thank you. That's all I need for now. If you have any questions before your consultation, please let us know.",
    });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask what type of property it is." },
          edges: [],
        },
      ]),
      llm,
    });
    const out = await drainWithSpeech(vm.run({ type: "begin" }));
    expect(out.speeches.join(" ")).toContain("What type of property is it?");
    expect(out.speeches.join(" ")).not.toMatch(/that's all I need/i);
    expect(out.speeches.join(" ")).not.toMatch(/^Ask /);
  });

  it("interpolates collected variables into static speech", async () => {
    const vm = new ConversationVm({
      flow: flowOf([say("greet", "Hello {{first_name}}")]),
      llm: fakeLlm(),
      variables: { first_name: "Ada" },
    });

    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Hello Ada"]);
  });

  it("honours the NO_RESPONSE_NEEDED sentinel instead of reading it aloud", async () => {
    const vm = new ConversationVm({
      flow: flowOf([say("listen", "NO_RESPONSE_NEEDED")]),
      llm: fakeLlm(),
    });

    expect(kinds(await drain(vm.run({ type: "begin" })))).toEqual(["await_user"]);
  });

  it("advances to the branch the caller's reply selects", async () => {
    const llm = fakeLlm({
      classify: (_m, choices) => choices.findIndex((c) => c === "caller says yes"),
    });
    const vm = new ConversationVm({
      flow: flowOf([
        say("ask", "Are you interested?", [
          edge("e1", "no", "caller says no"),
          edge("e2", "yes", "caller says yes"),
        ]),
        say("yes", "Great!"),
        say("no", "No problem."),
      ]),
      llm,
    });

    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "yeah go on" }));

    expect(speech(out)).toEqual(["Great!"]);
    expect(vm.nodeId).toBe("yes");
  });

  it("speaks the next collect line before the rest of the turn finishes", async () => {
    const llm: VmLlm = {
      async generate() {
        return "unused";
      },
      async *generateStream() {
        yield "unused";
      },
      async classify() {
        return 0;
      },
      async extract() {
        return {};
      },
    };
    const vm = new ConversationVm({
      flow: flowOf([
        say("ask", "Does that sound ok?", [edge("e1", "name", "caller says yes")]),
        say("name", "Can I take your name?"),
      ]),
      llm,
    });
    await drain(vm.run({ type: "begin" }));
    const gen = vm.run({ type: "user_utterance", text: "yes" });
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ type: "speak", text: "Can I take your name?" });
    const rest = await drain(gen);
    expect(speech(rest)).toEqual([]);
    expect(vm.nodeId).toBe("name");
  });

  it("takes another turn on the same node when no transition condition is met — in fresh words, not the line again", async () => {
    const llm = fakeLlm({ classify: () => -1 });
    const vm = new ConversationVm({
      flow: flowOf([say("ask", "What is your account number?", [edge("e1", "done", "gave a number")]), say("done", "Thanks")]),
      llm,
    });

    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "who is this?" }));

    // A fixed line the caller already heard isn't re-read verbatim: the reply is generated, answering
    // what they said and asking again.
    expect(speech(out)).toEqual(["[streamed]"]);
    const prompt = JSON.stringify(llm.calls.generate.at(-1));
    expect(prompt).toContain("What is your account number?");
    expect(prompt).toContain("Don't say it again");
    expect(vm.nodeId).toBe("ask");
  });

  it("still replays a fixed line word for word when the caller asks for it again", async () => {
    const vm = new ConversationVm({
      flow: flowOf([say("ask", "What is your account number?", [edge("e1", "done", "gave a number")]), say("done", "Thanks")]),
      llm: fakeLlm({ classify: () => -1 }),
    });
    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "pardon?" }));
    expect(speech(out)).toEqual(["What is your account number?"]);
  });

  it("waits silently on prompt nodes when routing misses instead of improvising", async () => {
    const llm = fakeLlm({
      classify: () => -1,
      generate: () => "What is the property address?",
    });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask for the property address only." },
          edges: [edge("e1", "done", "gave an address")],
        },
        say("done", "Thanks"),
      ]),
      llm,
    });

    await drainWithSpeech(vm.run({ type: "begin" }));
    const first = await drainWithSpeech(vm.run({ type: "user_utterance", text: "maybe later" }));
    expect(first.speeches).toEqual([]);
    expect(first.directives.some((d) => d.type === "await_user")).toBe(true);
    const second = await drain(vm.run({ type: "user_utterance", text: "still thinking" }));
    expect(speech(second)).toEqual([]);
    expect(second.some((d) => d.type === "await_user")).toBe(true);
    expect(vm.nodeId).toBe("ask");
  });

  it("clarifies a vacant/rented mishear instead of leaving the node", async () => {
    const tenureLlm = fakeLlm({ classify: () => -1 });
    const vm = new ConversationVm({
      flow: flowOf([
        say("tenure", "Is the property currently vacant or rented?", [
          edge("e1", "next", "user said vacant"),
          edge("e2", "rent", "user said rented"),
        ]),
        say("next", "Thanks"),
        say("rent", "Rented ok"),
      ]),
      llm: tenureLlm,
    });

    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "It is weekend." }));
    expect(speech(out)).toHaveLength(1);
    // The clarifying reply is generated from the node's own question.
    expect(JSON.stringify(tenureLlm.calls.generate.at(-1))).toMatch(/vacant or rented/i);
    expect(vm.nodeId).toBe("tenure");
  });

  it("follows skip_response without waiting for the caller", async () => {
    const intro: FlowNode = {
      ...say("intro", "Here is a disclaimer."),
      skip_response_edge: edge("skip", "ask", "Skip response"),
    };
    const vm = new ConversationVm({
      flow: flowOf([intro, say("ask", "What is your name?")]),
      llm: fakeLlm(),
    });
    const out = await drain(vm.run({ type: "begin" }));
    expect(speech(out)).toEqual(["Here is a disclaimer.", "What is your name?"]);
    expect(vm.nodeId).toBe("ask");
  });

  it("follows a conversation else edge when no prompt matches", async () => {
    const ask: FlowNode = {
      ...say("ask", "Anything else?", [edge("e1", "more", "caller wants to add more")]),
      else_edge: edge("else", "done", "Else"),
    };
    const vm = new ConversationVm({
      flow: flowOf([ask, say("more", "Go on"), say("done", "Moving on")]),
      llm: fakeLlm({ classify: () => -1 }),
    });
    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "That's it." }));
    expect(speech(out)).toEqual(["Moving on"]);
    expect(vm.nodeId).toBe("done");
  });

  it("starts else-path speech before the classifier returns", async () => {
    const order: string[] = [];
    let streamCalls = 0;
    const llm: VmLlm = {
      async generate() {
        return "Next question.";
      },
      async *generateStream() {
        streamCalls += 1;
        order.push("stream");
        yield "Next question.";
      },
      async classify() {
        await new Promise((r) => setTimeout(r, 25));
        order.push("classify");
        return -1;
      },
      async extract() {
        return {};
      },
    };
    const ask: FlowNode = {
      id: "ask",
      type: "conversation",
      instruction: { type: "prompt", text: "Ask if they want to add more." },
      edges: [edge("e1", "more", "caller wants to add more details about zebras")],
      else_edge: edge("else", "done", "Else"),
    };
    const done: FlowNode = {
      id: "done",
      type: "conversation",
      instruction: { type: "prompt", text: "Ask why they called today." },
    };
    const vm = new ConversationVm({
      flow: flowOf([ask, say("more", "Go on"), done]),
      llm,
    });
    await drainWithSpeech(vm.run({ type: "begin" }));
    const out = await drainWithSpeech(
      vm.run({ type: "user_utterance", text: "That's all thanks." }),
    );
    expect(order[0]).toBe("stream");
    expect(order).toContain("classify");
    expect(out.speeches.join(" ")).toContain("Next question");
    expect(vm.nodeId).toBe("done");
    // Prompt start + dest warm both stream; dest speech still races classify.
    expect(streamCalls).toBeGreaterThanOrEqual(1);
  });

  it("fans out speculative generation across every plausible destination when heuristic routing can't predict one", async () => {
    // Real latency bug: when no heuristic can predict the destination, routing falls through to
    // the LLM classifier — the slowest single step in a turn (1-2.3s observed). Response
    // generation for the chosen destination used to only start AFTER that classifier resolved,
    // stacking both. It should instead speculatively generate for every plausible destination
    // concurrently with the classifier call, then just reuse whichever one wins.
    let blueCalls = 0;
    let redCalls = 0;
    const llm: VmLlm = {
      async generate() {
        return "";
      },
      async *generateStream(messages) {
        const text = messages.map((m) => m.content).join(" ");
        if (text.includes("warmer")) {
          blueCalls++;
          yield "Noted, going warmer.";
        } else if (text.includes("cooler")) {
          redCalls++;
          yield "Noted, going cooler.";
        } else {
          yield "fallback";
        }
      },
      async classify() {
        return 1; // the classifier resolves ambiguity in favour of the second edge
      },
      async extract() {
        return {};
      },
    };
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask whether they prefer blue or red." },
          edges: [
            edge("e1", "blue_node", "the caller prefers blue"),
            edge("e2", "red_node", "the caller prefers red"),
          ],
        },
        {
          id: "blue_node",
          type: "conversation",
          instruction: { type: "prompt", text: "Say we're going warmer with the palette." },
        },
        {
          id: "red_node",
          type: "conversation",
          instruction: { type: "prompt", text: "Say we're going cooler with the palette." },
        },
      ]),
      llm,
    });
    await drainWithSpeech(vm.run({ type: "begin" }));
    // Nonsense input that no heuristic category (yes/no, property type, tenure, title, …) can
    // match — forces the real routing decision through `selectEdge`'s LLM classifier, same as
    // `predictedAdvanceNodeId`'s identical heuristic failing to predict a speculative target.
    const out = await drainWithSpeech(vm.run({ type: "user_utterance", text: "banana sandwich" }));

    // Both candidates were speculatively generated concurrently with the classifier call...
    expect(blueCalls).toBe(1);
    expect(redCalls).toBe(1);
    // ...but only the one the classifier actually picked is spoken — and reused, not regenerated.
    expect(out.speeches.join(" ")).toContain("cooler");
    expect(vm.nodeId).toBe("red_node");
  });

  it("reuses speculative speech started before the final transcript", async () => {
    let streamCalls = 0;
    const llm: VmLlm = {
      async generate() {
        return "What type of property is it?";
      },
      async *generateStream() {
        streamCalls += 1;
        yield "What type of property is it?";
      },
      async classify() {
        return 0;
      },
      async extract() {
        return {};
      },
    };
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask for the postcode." },
          edges: [edge("e1", "next", "user gave a postcode")],
        },
        {
          id: "next",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask why they want to sell." },
        },
      ]),
      llm,
    });
    await drainWithSpeech(vm.run({ type: "begin" }));
    vm.setSpeculativeSpeech("next", {
      partial: "SW1A 1AA",
      ctrl: new AbortController(),
      tokens: ["What type of property is it?"],
      done: Promise.resolve("What type of property is it?"),
    });
    const out = await drainWithSpeech(vm.run({ type: "user_utterance", text: "SW1A 1AA" }));
    expect(out.speeches.join(" ")).toContain("What type of property is it");
    expect(vm.nodeId).toBe("next");
    expect(streamCalls).toBe(1);
  });

  it("replays the last spoken line when the caller says what", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        say("ask", "Can I have your postcode?", [edge("e1", "next", "user gave a postcode")]),
        say("next", "Thanks"),
      ]),
      llm: fakeLlm({ classify: () => 0 }),
    });
    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "What?" }));
    expect(speech(out)).toEqual(["Can I have your postcode?"]);
    expect(vm.nodeId).toBe("ask");
  });

  it("routes spelled-out phone numbers without waiting for the LLM classifier", async () => {
    const llm = fakeLlm({
      classify: () => {
        throw new Error("classifier should not run");
      },
      generate: () => "Thanks, noted your number.",
    });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask_phone",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask for contact number." },
          edges: [edge("e1", "next", "caller provides phone number or contact number")],
        },
        say("next", "What is your email?"),
      ]),
      llm,
    });

    await drainWithSpeech(vm.run({ type: "begin" }));
    const out = await drainWithSpeech(
      vm.run({
        type: "user_utterance",
        text: "Double nine six four nine one nine triple zero.",
      }),
    );

    expect(out.speeches).toEqual(["What is your email?"]);
    expect(vm.nodeId).toBe("next");
    expect(llm.calls.classify).toHaveLength(0);
  });

  it("routes substantive address replies via heuristics without classifier or ack filler", async () => {
    const llm = fakeLlm({
      classify: () => -1,
      generate: () => "Got it, thanks for that.",
    });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "prompt", text: "Ask for the property address only." },
          edges: [edge("e1", "done", "gave an exact street address")],
        },
        say("done", "Thanks"),
      ]),
      llm,
    });

    await drainWithSpeech(vm.run({ type: "begin" }));
    const out = await drainWithSpeech(
      vm.run({ type: "user_utterance", text: "Ten Upping Street London" }),
    );

    expect(out.speeches).toEqual(["Thanks"]);
    expect(vm.nodeId).toBe("done");
    expect(llm.calls.classify).toHaveLength(0);
    // Opening prompt node may generate once; no extra ack filler on stay-put routing miss.
    expect(llm.calls.generate.length).toBeLessThanOrEqual(1);
  });

  it("records both sides of the conversation for downstream routing", async () => {
    const vm = new ConversationVm({ flow: flowOf([say("greet", "Hello")]), llm: fakeLlm({ classify: () => -1 }) });

    await drain(vm.run({ type: "begin" }));
    await drain(vm.run({ type: "user_utterance", text: "hi there" }));

    expect(vm.getTranscript().map((m) => `${m.role}:${m.content}`)).toEqual([
      "assistant:Hello",
      "user:hi there",
      "assistant:a generated line",
    ]);
  });
});

describe("ConversationVm.isLikelyStillSpeaking", () => {
  it("returns true when the classifier judges the partial mid-sentence", async () => {
    const llm = fakeLlm({ classify: () => 1 });
    const vm = new ConversationVm({ flow: flowOf([say("greet", "Hi")]), llm });
    await drain(vm.run({ type: "begin" }));

    await expect(vm.isLikelyStillSpeaking("my postcode is P R five")).resolves.toBe(true);
  });

  it("returns false when the classifier judges the thought finished", async () => {
    const llm = fakeLlm({ classify: () => 0 });
    const vm = new ConversationVm({ flow: flowOf([say("greet", "Hi")]), llm });
    await drain(vm.run({ type: "begin" }));

    await expect(vm.isLikelyStillSpeaking("it's a house")).resolves.toBe(false);
  });

  it("never blocks or throws on classifier failure — no signal, not an error", async () => {
    const llm: VmLlm = {
      generate: async () => "",
      classify: async () => {
        throw new Error("classifier down");
      },
      extract: async () => ({}),
    };
    const vm = new ConversationVm({ flow: flowOf([say("greet", "Hi")]), llm });
    await drain(vm.run({ type: "begin" }));

    await expect(vm.isLikelyStillSpeaking("something")).resolves.toBe(false);
  });

  it("skips the classifier entirely for empty text", async () => {
    const llm = fakeLlm();
    const vm = new ConversationVm({ flow: flowOf([say("greet", "Hi")]), llm });
    await drain(vm.run({ type: "begin" }));

    await expect(vm.isLikelyStillSpeaking("   ")).resolves.toBe(false);
    expect(llm.calls.classify).toHaveLength(0);
  });
});

// ─── End, branch, extract ─────────────────────────────────────────────────────

describe("ConversationVm terminal and logic nodes", () => {
  it("speaks the closing line then ends the call", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        say("greet", "Hi", [edge("e1", "bye")]),
        { id: "bye", type: "end", instruction: { type: "static_text", text: "Goodbye!" } },
      ]),
      llm: fakeLlm(),
    });

    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "nothing else" }));

    expect(speech(out)).toEqual(["Goodbye!"]);
    expect(out.at(-1)).toEqual({ type: "end_call", nodeId: "bye", reason: "flow_ended" });
    expect(vm.isEnded).toBe(true);
  });

  it("passes through a branch node without speaking", async () => {
    const llm = fakeLlm({ classify: (_m, c) => c.findIndex((x) => x === "balance is overdue") });
    const vm = new ConversationVm({
      flow: flowOf([
        { id: "split", type: "branch", edges: [edge("e1", "current", "balance is current"), edge("e2", "chase", "balance is overdue")] },
        say("current", "All good"),
        say("chase", "You have an overdue balance"),
      ]),
      llm,
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(speech(out)).toEqual(["You have an overdue balance"]);
  });

  it("falls back to a branch else_edge when nothing matches", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "split",
          type: "branch",
          edges: [edge("e1", "vip", "caller is a VIP")],
          else_edge: edge("else", "standard", "Else"),
        },
        say("vip", "VIP service"),
        say("standard", "Standard service"),
      ]),
      llm: fakeLlm({ classify: () => -1 }),
    });

    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Standard service"]);
  });

  it("extracts declared variables and continues without waiting", async () => {
    const llm = fakeLlm({ extract: () => ({ postcode: "SW1A 1AA" }) });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "grab",
          type: "extract_dynamic_variables",
          instruction: { type: "prompt", text: "Extract the postcode" },
          variables: [{ name: "postcode", description: "the caller's postcode", type: "string" }],
          edges: [edge("e1", "confirm")],
        },
        say("confirm", "Got it: {{postcode}}"),
      ]),
      llm,
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out[0]).toEqual({ type: "variables", nodeId: "grab", values: { postcode: "SW1A 1AA" } });
    expect(speech(out)).toEqual(["Got it: SW1A 1AA"]);
    expect(vm.getVariables()).toEqual({ postcode: "SW1A 1AA" });
    expect(llm.calls.extract[0].fields.map((f) => f.name)).toEqual(["postcode"]);
  });

  it("keeps the call alive when extraction fails", async () => {
    const llm: VmLlm = {
      generate: async () => "",
      classify: async () => 0,
      extract: async () => {
        throw new Error("extractor down");
      },
    };
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "grab",
          type: "extract_dynamic_variables",
          variables: [{ name: "postcode", description: "postcode", type: "string" }],
          edges: [edge("e1", "next")],
        },
        say("next", "Carrying on"),
      ]),
      llm,
      hooks: { log: () => {} },
    });

    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Carrying on"]);
  });

  it("still advances when no declared edge condition matches — extraction is a capture step, not a branch", async () => {
    const llm = fakeLlm({ extract: () => ({ postcode: "SW1A 1AA" }), classify: () => -1 });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "grab",
          type: "extract_dynamic_variables",
          instruction: { type: "prompt", text: "Extract the postcode" },
          variables: [{ name: "postcode", description: "the caller's postcode", type: "string" }],
          // A real condition that won't match anything the fake LLM's classify(-1) picks —
          // this used to dead-end the call right after extraction.
          edges: [edge("e1", "confirm", "caller wants to proceed")],
        },
        say("confirm", "Got it: {{postcode}}"),
      ]),
      llm,
    });
    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Got it: SW1A 1AA"]);
  });

  it("prefers an explicit else_edge over the last-edge default when nothing else matches", async () => {
    const llm = fakeLlm({ extract: () => ({ postcode: "SW1A 1AA" }), classify: () => -1 });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "grab",
          type: "extract_dynamic_variables",
          variables: [{ name: "postcode", description: "the caller's postcode", type: "string" }],
          edges: [edge("e1", "wrong", "some condition that never matches")],
          else_edge: edge("else", "fallback", "Else"),
        } as FlowNode,
        say("wrong", "Should not reach here"),
        say("fallback", "Fallback reached"),
      ]),
      llm,
    });
    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Fallback reached"]);
  });
});

// ─── Function nodes ───────────────────────────────────────────────────────────

describe("ConversationVm function nodes", () => {
  const bookingNode = (overrides: Record<string, unknown> = {}): FlowNode =>
    ({
      id: "book",
      type: "function",
      name: "book_appointment",
      tool_id: "book_appointment",
      tool_type: "local",
      edges: [edge("e1", "done")],
      ...overrides,
    }) as FlowNode;

  it("runs the tool and waits when the function has no outgoing edge", async () => {
    const calls: string[] = [];
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "book",
          type: "function",
          name: "book_appointment",
          tool_id: "book_appointment",
          tool_type: "local",
          edges: [],
        } as FlowNode,
      ]),
      llm: fakeLlm(),
      hooks: {
        executeTool: async (inv) => {
          calls.push(inv.toolName);
          return { ok: true, output: '{"reference":"AB12"}' };
        },
      },
    });
    const out = await drain(vm.run({ type: "begin" }));
    expect(calls).toEqual(["book_appointment"]);
    expect(out.find((d) => d.type === "tool_call")).toMatchObject({
      ok: true,
      toolId: "book_appointment",
    });
    expect(out.some((d) => d.type === "end_call")).toBe(false);
    expect(kinds(out)).toContain("await_user");
  });

  it("runs the tool, reports the result and continues", async () => {
    const calls: string[] = [];
    const vm = new ConversationVm({
      flow: flowOf([bookingNode(), say("done", "Booked")]),
      llm: fakeLlm(),
      hooks: {
        executeTool: async (inv) => {
          calls.push(inv.toolName);
          return { ok: true, output: '{"reference":"AB12"}' };
        },
      },
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(calls).toEqual(["book_appointment"]);
    expect(out.find((d) => d.type === "tool_call")).toMatchObject({ ok: true, toolId: "book_appointment" });
    expect(speech(out)).toEqual(["Booked"]);
  });

  it("does not read a Call-tool instruction aloud as the filler line", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        bookingNode({
          speak_during_execution: true,
          instruction: {
            type: "prompt",
            text: "Call get_available_slots with requested_day and requested_time set to exactly what the lead said.",
          },
        }),
        say("done", "Booked"),
      ]),
      llm: fakeLlm(),
      hooks: { executeTool: async () => ({ ok: true, output: "{}" }) },
    });
    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Booked"]);
  });

  // Silence after a failed tool left a caller hearing only "Are you still there?" on a live test call.
  // The line is built from the tool's outcome — never from the node's own instruction, which is what
  // used to produce "I am working on booking your appointment now" — and says it was not done.
  it("speaks about a failed tool from its outcome, never from the function node's instruction", async () => {
    const llm = fakeLlm({ generate: () => "Sorry, I couldn't book that just now." });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "book",
          type: "function",
          name: "book_appointment",
          tool_id: "book_appointment",
          tool_type: "local",
          edges: [],
          instruction: { type: "prompt", text: "Call book_appointment with name and email." },
        } as FlowNode,
      ]),
      llm,
      hooks: { executeTool: async () => ({ ok: false, output: '{"error":"fetch failed"}' }) },
    });
    const begin = await drain(vm.run({ type: "begin" }));
    expect(begin.some((d) => d.type === "speak")).toBe(true);
    const after = await drain(vm.run({ type: "user_utterance", text: "Okay." }));
    expect(after.some((d) => d.type === "speak")).toBe(true);
    for (const messages of llm.calls.generate) {
      const tail = messages.at(-1)!.content;
      expect(tail).not.toContain("Call book_appointment with name and email.");
      expect(tail).toMatch(/did not work/);
    }

    const goodbye = await drain(vm.run({ type: "user_utterance", text: "No, goodbye." }));
    expect(goodbye.some((d) => d.type === "end_call")).toBe(true);
  });

  it("fills tool arguments from collected variables when extract is empty", async () => {
    let seen: Record<string, unknown> = {};
    const vm = new ConversationVm({
      flow: flowOf([
        bookingNode({
          parameters: {
            type: "object",
            properties: {
              email: { type: "string" },
              name: { type: "string" },
            },
          },
        }),
        say("done", "Booked"),
      ]),
      llm: fakeLlm({ extract: () => ({}) }),
      hooks: {
        executeTool: async (inv) => {
          seen = inv.args;
          return { ok: true, output: "{}" };
        },
      },
      variables: { first_name: "Michelle", last_name: "Sarah", email: "Michelle.Sarah@example.com" },
    });
    await drain(vm.run({ type: "begin" }));
    expect(seen).toMatchObject({
      email: "Michelle.Sarah@example.com",
      name: "Michelle Sarah",
    });
  });

  it("speaks a filler line while the tool runs", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        bookingNode({ speak_during_execution: true, execution_message_description: "One moment" }),
        say("done", "Booked"),
      ]),
      llm: fakeLlm(),
      hooks: { executeTool: async () => ({ ok: true, output: "{}" }) },
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out[0]).toEqual({ type: "speak", nodeId: "book", text: "One moment", interruptible: true });
  });

  it("takes the else_edge when the tool fails", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        bookingNode({ else_edge: edge("else", "sorry", "Failed") }),
        say("done", "Booked"),
        say("sorry", "That did not work"),
      ]),
      llm: fakeLlm(),
      hooks: { executeTool: async () => ({ ok: false, output: '{"error":"no slots"}' }) },
    });

    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["That did not work"]);
  });

  it("does not wait for a fire-and-forget tool", async () => {
    let settled = false;
    const vm = new ConversationVm({
      flow: flowOf([bookingNode({ wait_for_result: false }), say("done", "Moving on")]),
      llm: fakeLlm(),
      hooks: {
        executeTool: async () => {
          await new Promise((r) => setTimeout(r, 30));
          settled = true;
          return { ok: true, output: "{}" };
        },
      },
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(speech(out)).toEqual(["Moving on"]);
    expect(kinds(out)).not.toContain("tool_call");
    expect(settled).toBe(false);
  });

  it("ends the call when a hang-up tool reports it", async () => {
    const vm = new ConversationVm({
      flow: flowOf([bookingNode(), say("done", "unreachable")]),
      llm: fakeLlm(),
      hooks: { executeTool: async () => ({ ok: true, output: "{}", endCall: true }) },
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out.at(-1)).toMatchObject({ type: "end_call", reason: "flow_ended" });
    expect(speech(out)).toEqual([]);
  });

  it("fills declared webhook parameters from the conversation", async () => {
    let seenArgs: unknown;
    const llm = fakeLlm({ extract: () => ({ payload: '{"x":1}' }) });
    const vm = new ConversationVm({
      flow: flowOf([
        bookingNode({
          tool_type: "webhook",
          url: "https://example.test/hook?w={{workspace}}",
          parameters: { type: "object", properties: { payload: { type: "string", description: "body" } }, required: [] },
        }),
        say("done", "ok"),
      ]),
      llm,
      variables: { workspace: "acme" },
      hooks: {
        executeTool: async (inv) => {
          seenArgs = inv.args;
          expect(inv.url).toBe("https://example.test/hook?w=acme");
          return { ok: true, output: "{}" };
        },
      },
    });
    await drain(vm.run({ type: "begin" }));

    expect(seenArgs).toEqual({ payload: '{"x":1}' });
  });

  it("promotes tool-returned variables into the store", async () => {
    const vm = new ConversationVm({
      flow: flowOf([bookingNode(), say("done", "Reference {{reference}}")]),
      llm: fakeLlm(),
      hooks: { executeTool: async () => ({ ok: true, output: "{}", variables: { reference: "AB12" } }) },
    });

    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Reference AB12"]);
  });

  it("survives a missing tool executor by taking the failure path", async () => {
    const vm = new ConversationVm({
      flow: flowOf([bookingNode({ else_edge: edge("else", "sorry", "Failed") }), say("done", "Booked"), say("sorry", "Cannot do that")]),
      llm: fakeLlm(),
      hooks: { log: () => {} },
    });

    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Cannot do that"]);
  });
});

// ─── DTMF, SMS, code ──────────────────────────────────────────────────────────

describe("ConversationVm press_digit, sms and code nodes", () => {
  it("waits for a digit and routes on a literal match without a classifier", async () => {
    const llm = fakeLlm();
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "menu",
          type: "press_digit",
          instruction: { type: "static_text", text: "Press 1 for sales, 2 for support" },
          pause_detection_ms: 2500,
          edges: [edge("e1", "sales", "caller presses 1"), edge("e2", "support", "caller presses 2")],
        },
        say("sales", "Sales here"),
        say("support", "Support here"),
      ]),
      llm,
    });

    const first = await drain(vm.run({ type: "begin" }));
    expect(first).toContainEqual({ type: "await_digit", nodeId: "menu", pauseDetectionMs: 2500 });

    const out = await drain(vm.run({ type: "digit", digit: "2" }));
    expect(speech(out)).toEqual(["Support here"]);
    expect(llm.calls.classify).toHaveLength(0);
  });

  it("does not confuse digit 1 with a condition about 11", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "menu",
          type: "press_digit",
          edges: [edge("e1", "eleven", "caller presses 11"), edge("e2", "one", "caller presses 1")],
        },
        say("eleven", "Eleven"),
        say("one", "One"),
      ]),
      llm: fakeLlm(),
    });

    await drain(vm.run({ type: "begin" }));
    expect(speech(await drain(vm.run({ type: "digit", digit: "1" })))).toEqual(["One"]);
  });

  it("routes an SMS node by whether sending succeeded", async () => {
    const build = (ok: boolean) =>
      new ConversationVm({
        flow: flowOf([
          {
            id: "text",
            type: "sms",
            instruction: { type: "static_text", text: "Your code is {{code}}" },
            success_edge: edge("s", "sent", "Sent successfully"),
            failed_edge: edge("f", "failed", "Failed to send"),
          },
          say("sent", "Sent it"),
          say("failed", "Could not send"),
        ]),
        llm: fakeLlm(),
        variables: { code: "9931" },
        hooks: { sendSms: async () => ok },
      });

    const good = await drain(build(true).run({ type: "begin" }));
    expect(good).toContainEqual({ type: "sms", nodeId: "text", message: "Your code is 9931", ok: true });
    expect(speech(good)).toEqual(["Sent it"]);

    expect(speech(await drain(build(false).run({ type: "begin" })))).toEqual(["Could not send"]);
  });

  it("skips a code node rather than evaluating flow-authored JavaScript", async () => {
    const logs: string[] = [];
    const vm = new ConversationVm({
      flow: flowOf([
        { id: "calc", type: "code", code: "process.exit(1)", edges: [edge("e1", "next")] },
        say("next", "Still here"),
      ]),
      llm: fakeLlm(),
      hooks: { log: (m) => logs.push(m) },
    });

    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Still here"]);
    expect(logs.join(" ")).toMatch(/no runCode hook/);
  });

  it("merges variables from a sandboxed code hook when one is provided", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        { id: "calc", type: "code", code: "return { total: 7 }", edges: [edge("e1", "next")] },
        say("next", "Total is {{total}}"),
      ]),
      llm: fakeLlm(),
      hooks: { runCode: async () => ({ total: 7 }) },
    });

    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Total is 7"]);
  });
});

// ─── Transfers ────────────────────────────────────────────────────────────────

describe("ConversationVm transfer and agent swap", () => {
  const transferNode = (dest: Record<string, unknown>, extra: Record<string, unknown> = {}): FlowNode =>
    ({
      id: "xfer",
      type: "transfer_call",
      transfer_destination: dest,
      transfer_option: { type: "cold_transfer" },
      ...extra,
    }) as FlowNode;

  it("emits a predefined transfer and waits for the outcome", async () => {
    const vm = new ConversationVm({
      flow: flowOf([transferNode({ type: "predefined", number: "+447412345678" })]),
      llm: fakeLlm(),
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out).toContainEqual({
      type: "transfer_call",
      nodeId: "xfer",
      destination: "+447412345678",
      transferType: "cold_transfer",
      sipHeaders: undefined,
    });
    // The call is not over yet: the transfer-failed edge is still reachable.
    expect(vm.isEnded).toBe(false);

    const done = await drain(vm.run({ type: "transfer_result", ok: true }));
    expect(done).toContainEqual({ type: "end_call", nodeId: "xfer", reason: "transferred" });
  });

  it("follows the transfer-failed edge when the carrier could not connect", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        transferNode({ type: "predefined", number: "+447412345678" }, { edge: edge("f", "sorry", "Transfer failed") }),
        say("sorry", "Nobody is available"),
      ]),
      llm: fakeLlm(),
    });

    await drain(vm.run({ type: "begin" }));
    expect(speech(await drain(vm.run({ type: "transfer_result", ok: false })))).toEqual(["Nobody is available"]);
  });

  it("resolves an inferred destination from a collected variable", async () => {
    const llm = fakeLlm();
    const vm = new ConversationVm({
      flow: flowOf([transferNode({ type: "inferred", prompt: "callback_number" })]),
      llm,
      variables: { callback_number: "+441234567890" },
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out[0]).toMatchObject({ type: "transfer_call", destination: "+441234567890" });
    // Already known, so there is nothing to ask the model about.
    expect(llm.calls.extract).toHaveLength(0);
  });

  it("asks the conversation for an inferred destination that was never collected", async () => {
    const llm = fakeLlm({ extract: () => ({ callback_number: "+441111111111" }) });
    const vm = new ConversationVm({
      flow: flowOf([transferNode({ type: "inferred", prompt: "callback_number" })]),
      llm,
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out[0]).toMatchObject({ type: "transfer_call", destination: "+441111111111" });
  });

  it("reports an error and takes the failed edge when no destination resolves", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        transferNode({ type: "predefined", number: "" }, { edge: edge("f", "sorry", "Transfer failed") }),
        say("sorry", "Cannot transfer"),
      ]),
      llm: fakeLlm(),
      hooks: { log: () => {} },
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(kinds(out)).toContain("error");
    expect(speech(out)).toEqual(["Cannot transfer"]);
  });

  it("carries warm-transfer briefing, timeout and caller-ID settings through to the directive", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        transferNode(
          { type: "predefined", number: "+447412345678" },
          {
            transfer_option: {
              type: "warm_transfer",
              public_handoff_option: { type: "prompt", prompt: "Transferring you now." },
              private_handoff_option: { type: "static_message", message: "Caller wants a refund." },
              agent_detection_timeout_ms: 45000,
              show_transferee_as_caller: true,
              on_hold_music: "ringtone",
            },
          },
        ),
      ]),
      llm: fakeLlm(),
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out[0]).toMatchObject({
      type: "transfer_call",
      transferType: "warm_transfer",
      warmOptions: {
        publicHandoffText: "Transferring you now.",
        privateHandoffText: "Caller wants a refund.",
        ringTimeoutMs: 45000,
        showTransfereeAsCaller: true,
        onHoldMusic: "ringtone",
      },
    });
  });

  it("does not attach warmOptions to a cold transfer", async () => {
    const vm = new ConversationVm({
      flow: flowOf([transferNode({ type: "predefined", number: "+447412345678" })]),
      llm: fakeLlm(),
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect((out[0] as { warmOptions?: unknown }).warmOptions).toBeUndefined();
  });

  it("falls back to the plain ring-duration field when there's no agent_detection_timeout_ms", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        transferNode(
          { type: "predefined", number: "+447412345678" },
          { transfer_option: { type: "warm_transfer", transfer_ring_duration_ms: 20000 } },
        ),
      ]),
      llm: fakeLlm(),
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out[0]).toMatchObject({ warmOptions: { ringTimeoutMs: 20000 } });
  });

  it("hands off on agent_swap and stops driving the call", async () => {
    const vm = new ConversationVm({
      flow: flowOf([{ id: "swap", type: "agent_swap", agent_id: "agent_123", agent_version: 4 }]),
      llm: fakeLlm(),
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out[0]).toEqual({ type: "agent_swap", nodeId: "swap", agentId: "agent_123", agentVersion: 4 });
    expect(out.at(-1)).toMatchObject({ type: "end_call", reason: "agent_swapped" });
  });
});

// ─── Global nodes and loop safety ─────────────────────────────────────────────

describe("ConversationVm global nodes", () => {
  const flowWithGlobal = (returnToPrevious: boolean): ConversationFlow =>
    flowOf([
      say("ask", "How can I help?", [edge("e1", "done", "the caller is finished")]),
      say("done", "Thanks"),
      {
        ...say("human", "Putting you through to a colleague"),
        global_node_setting: { condition: "caller asks for a human", return_to_previous: returnToPrevious },
      },
    ]);

  it("pre-empts the current node's edges when a global condition fires", async () => {
    // The global check runs first and claims the turn.
    const llm = fakeLlm({ classify: (_m, choices) => (choices.includes("caller asks for a human") ? 0 : -1) });
    const vm = new ConversationVm({ flow: flowWithGlobal(false), llm });

    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "let me talk to a person" }));

    expect(speech(out)).toEqual(["Putting you through to a colleague"]);
    expect(vm.nodeId).toBe("human");
  });

  it("returns to the interrupted node when the global node asks to", async () => {
    const llm = fakeLlm({ classify: (_m, choices) => (choices.includes("caller asks for a human") ? 0 : -1) });
    const vm = new ConversationVm({ flow: flowWithGlobal(true), llm, hooks: { log: () => {} } });

    await drain(vm.run({ type: "begin" }));
    await drain(vm.run({ type: "user_utterance", text: "can I speak to a human" }));
    expect(vm.nodeId).toBe("human");
    // The global node has no outgoing edges, so the next reply is routed from "ask" — the step the
    // caller left — rather than re-running it. Nothing matches here, so "ask" replies in fresh words.
    const classifiedBefore = llm.calls.classify.length;
    const out = await drain(vm.run({ type: "user_utterance", text: "actually never mind" }));

    expect(speech(out)).toEqual(["[streamed]"]);
    expect(JSON.stringify(llm.calls.generate.at(-1))).toContain("How can I help?");
    expect(vm.nodeId).toBe("ask");
    // Globals were already checked for this reply; only the edge check from "ask" is new.
    expect(llm.calls.classify.length - classifiedBefore).toBeLessThanOrEqual(2);
  });

  it("after a return-to-previous global node, moves on from the step the caller left when their reply answers it", async () => {
    const llm = fakeLlm({
      classify: (_m, choices) =>
        choices.includes("caller asks for a human") ? (choices.length > 2 ? -1 : 0) : choices.indexOf("the caller is finished"),
    });
    const vm = new ConversationVm({ flow: flowWithGlobal(true), llm, hooks: { log: () => {} } });
    await drain(vm.run({ type: "begin" }));
    // Into the global node…
    await drain(vm.run({ type: "user_utterance", text: "can I speak to a human" }));
    expect(vm.nodeId).toBe("human");
    // …and the caller's next reply is routed from "ask": it matches "finished", so the call moves on.
    const out = await drain(vm.run({ type: "user_utterance", text: "I'm finished, thanks" }));
    expect(speech(out)).toEqual(["Thanks"]);
    expect(vm.nodeId).toBe("done");
  });

  it("leaves the scripted path alone when no global condition matches", async () => {
    const llm = fakeLlm({ classify: (_m, choices) => (choices.includes("the caller is finished") ? 0 : -1) });
    const vm = new ConversationVm({ flow: flowWithGlobal(false), llm });

    await drain(vm.run({ type: "begin" }));
    expect(speech(await drain(vm.run({ type: "user_utterance", text: "that is all" })))).toEqual(["Thanks"]);
  });
});

describe("ConversationVm safety rails", () => {
  it("breaks out of a loop of non-blocking nodes instead of spinning forever", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        { id: "a", type: "branch", edges: [edge("e1", "b")] },
        { id: "b", type: "branch", edges: [edge("e2", "a")] },
      ]),
      llm: fakeLlm(),
      maxStepsPerTurn: 6,
      hooks: { log: () => {} },
    });
    const out = await drain(vm.run({ type: "begin" }));

    expect(out.at(-1)).toMatchObject({ type: "end_call", reason: "step_limit" });
    expect(out.filter((d) => d.type === "error")).toHaveLength(1);
  });

  it("ends cleanly when a flow has no executable nodes", async () => {
    const vm = new ConversationVm({ flow: { nodes: [] }, llm: fakeLlm(), hooks: { log: () => {} } });
    const out = await drain(vm.run({ type: "begin" }));

    expect(kinds(out)).toEqual(["error", "end_call"]);
    expect(vm.isEnded).toBe(true);
  });

  it("ends the call at a dead end rather than going silent", async () => {
    const vm = new ConversationVm({
      flow: flowOf([{ id: "split", type: "branch", edges: [] }]),
      llm: fakeLlm(),
      hooks: { log: () => {} },
    });

    expect(await drain(vm.run({ type: "begin" }))).toContainEqual({
      type: "end_call",
      nodeId: "split",
      reason: "dead_end",
    });
  });

  it("ignores input once the call has ended", async () => {
    const vm = new ConversationVm({
      flow: flowOf([{ id: "bye", type: "end", instruction: { type: "static_text", text: "Bye" } }]),
      llm: fakeLlm(),
    });

    await drain(vm.run({ type: "begin" }));
    expect(await drain(vm.run({ type: "user_utterance", text: "hello?" }))).toEqual([]);
  });

  it("only begins once", async () => {
    const vm = new ConversationVm({ flow: flowOf([say("greet", "Hi")]), llm: fakeLlm() });

    expect(speech(await drain(vm.run({ type: "begin" })))).toEqual(["Hi"]);
    expect(await drain(vm.run({ type: "begin" }))).toEqual([]);
  });

  it("captures a collect answer via real extraction, into the matching declared variable", async () => {
    // Understanding "which field does this answer" is now genuine LLM extraction — no more regex
    // guessing from the node's instruction text — so the fake LLM's `extract` decides the mapping,
    // the same way it would for a real `execExtract` call.
    const llm = fakeLlm({ classify: () => 0, extract: () => ({ title: "Mrs" }) });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "title",
          type: "conversation",
          instruction: { type: "static_text", text: "Ask the preferred title" },
          edges: [edge("e1", "next", "got an answer")],
        },
        say("next", "Thanks {{title}}"),
      ]),
      llm,
      variableNames: ["title"],
    });

    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "Mrs" }));
    expect(out.find((d) => d.type === "variables")).toMatchObject({
      type: "variables",
      values: { title: "Mrs" },
    });
    expect(vm.getVariables().title).toBe("Mrs");
  });

  it("lets a live correction overwrite a value captured earlier in the same call", async () => {
    // Real bug: caller says "Adios" for their name, then later corrects "no, it's actually Arjo" —
    // the agent's NEXT line reads the correction back fine (straight off conversation history),
    // but the stored variable — the one CRM/post-call data actually reads — kept "Adios" forever.
    let answer = "Adios";
    const llm = fakeLlm({ classify: () => 0, extract: () => ({ first_name: answer }) });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "static_text", text: "Ask the caller's first name" },
          edges: [edge("e1", "ask", "")], // stays put — models the caller re-answering on the same node
        },
      ]),
      llm,
      variableNames: ["first_name"],
    });

    await drain(vm.run({ type: "begin" }));
    await drain(vm.run({ type: "user_utterance", text: "Adios" }));
    expect(vm.getVariables().first_name).toBe("Adios");

    answer = "Arjo";
    const corrected = await drain(vm.run({ type: "user_utterance", text: "No, it's Arjo" }));
    expect(corrected.find((d) => d.type === "variables")).toMatchObject({
      values: { first_name: "Arjo" },
    });
    expect(vm.getVariables().first_name).toBe("Arjo");
  });

  it("splits a multi-field correction across the fields it actually mentions, instead of dumping the whole sentence into one", async () => {
    // Real bug: this exact sentence, said as a correction, got stored verbatim as `first_name`
    // ("My email address is arjavirani123 at the rate gmail.com and my name is Arju.") — the
    // node only ever asked about one field, but the reply answered two. Real LLM extraction (not
    // a single-field regex guess) is what makes this work at all: one call, both facts understood.
    const llm = fakeLlm({
      classify: () => 0,
      extract: () => ({
        email_address: "arjavirani123@gmail.com",
        first_name: "Arju",
      }),
    });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "confirm",
          type: "conversation",
          instruction: { type: "static_text", text: "Confirm the caller's email address" },
          edges: [edge("e1", "confirm", "")],
        },
      ]),
      llm,
      variableNames: ["first_name", "email_address"],
    });

    await drain(vm.run({ type: "begin" }));
    const out = await drain(
      vm.run({
        type: "user_utterance",
        text: "My email address is arjavirani123 at the rate gmail.com and my name is Arju.",
      }),
    );

    expect(out.find((d) => d.type === "variables")).toMatchObject({
      values: { email_address: "arjavirani123@gmail.com", first_name: "Arju" },
    });
    expect(vm.getVariables().first_name).toBe("Arju");
    expect(vm.getVariables().email_address).toBe("arjavirani123@gmail.com");
    // The whole sentence must not also land verbatim in either field.
    expect(vm.getVariables().first_name).not.toContain("email address");
  });

  it("captures nothing when extraction finds nothing usable, rather than storing raw text as a guess", async () => {
    const llm = fakeLlm({ classify: () => 0, extract: () => ({}) });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "static_text", text: "Ask the caller's first name" },
          edges: [edge("e1", "ask", "")],
        },
      ]),
      llm,
      variableNames: ["first_name"],
    });

    await drain(vm.run({ type: "begin" }));
    const text = "my email and phone number are both wrong, please skip that for now";
    const out = await drain(vm.run({ type: "user_utterance", text }));
    expect(out.find((d) => d.type === "variables")).toBeUndefined();
    expect(vm.getVariables().first_name).toBeUndefined();
  });

  it("still protects a value seeded before the call (CRM/lead data) from being overwritten", async () => {
    const llm = fakeLlm({ classify: () => 0, extract: () => ({ first_name: "Someone Else" }) });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "static_text", text: "Ask the caller's first name" },
          edges: [edge("e1", "next", "got an answer")],
        },
        say("next", "Thanks"),
      ]),
      llm,
      variables: { first_name: "Sarah" },
      variableNames: ["first_name"],
    });

    await drain(vm.run({ type: "begin" }));
    await drain(vm.run({ type: "user_utterance", text: "Unrelated substantive reply" }));
    // Never captured live during this call — the seed stands, even though extraction returned
    // something for it (a value seeded before the call, never touched by `rememberVariables`
    // during the call, is protected regardless of what extraction thinks it heard).
    expect(vm.getVariables().first_name).toBe("Sarah");
  });

  it("does not store a malformed email — the same kind-validator extraction already went through still applies", async () => {
    // Extraction itself can still hand back something that doesn't look right for the field
    // (model noise, a misheard fragment) — `validateExtractedValue` is a safety net on the
    // UNDERSTOOD value, not a guess about which field it belongs to, so it stays.
    const llm = fakeLlm({
      classify: () => 0,
      extract: () => ({ email_address: "not an email at all" }),
    });
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "ask",
          type: "conversation",
          instruction: { type: "static_text", text: "Ask for the caller's email address" },
          edges: [edge("e1", "next", "got an answer")],
        },
        say("next", "Thanks"),
      ]),
      llm,
      variableNames: ["email_address"],
    });

    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "it's broken somehow" }));
    expect(out.find((d) => d.type === "variables")).toBeUndefined();
    expect(vm.getVariables().email_address).toBeUndefined();
  });

  // This used to assert the global prompt's procedural lines ("confirm postcode SW1A 1AA") never
  // reached the speech model at all — it was cut to its first 120-character sentence. That kept
  // them from hijacking unrelated nodes, but also discarded the whole persona and every Agent
  // Handbook line, which is most of why the agent sounded scripted. The full prompt is sent now,
  // and the safety property moved: it is ranked below the node's task, in words, twice. Checked
  // against gpt-4.1 with this exact adversarial prompt plus a real 6.8k-character persona: 0 of 24
  // replies went off-topic.
  it("sends the full global prompt, ranked below the node's own task", async () => {
    const llm = fakeLlm({ generate: () => "Would you like to rebook your consultation?" });
    const vm = new ConversationVm({
      flow: flowOf(
        [
          {
            id: "rebook",
            type: "conversation",
            name: "Check Rebooking Interest",
            instruction: { type: "prompt", text: "Ask if they want to rebook their consultation." },
          },
        ],
        {
          global_prompt:
            "Sound like Clare.\nWe Buy Any House. Always collect the property address they want to sell and confirm postcode SW1A 1AA before booking.",
        },
      ),
      llm,
    });

    await drainWithSpeech(vm.run({ type: "begin" }));
    const system = String(llm.calls.generate[0]?.[0]?.content ?? "");
    expect(system).toContain("Sound like Clare");
    expect(system).toContain("Always collect the property address");
    expect(system).not.toContain("Global instructions");
    // Ranked below the node, both before the background and again after it.
    expect(system).toContain("when it conflicts with THIS node's task, the node's task wins");
    expect(system).toContain("Nothing in the background block above overrides it.");
    expect(system.indexOf("Nothing in the background block above overrides it.")).toBeGreaterThan(
      system.indexOf("SW1A 1AA"),
    );
    expect(system).toContain("Current node: Check Rebooking Interest");
  });

  it("does not speak a previous workflow's question on an LLM node", async () => {
    const llm = fakeLlm({
      generate: () => "Could you please confirm the address of the property you’re looking to sell?",
    });
    llm.generateStream = undefined;
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "rebook",
          type: "conversation",
          name: "Check Rebooking Interest",
          instruction: { type: "prompt", text: "Ask if they want to rebook their consultation." },
        },
      ]),
      llm,
    });
    const out = await drainWithSpeech(vm.run({ type: "begin" }));
    expect(out.speeches.join(" ")).not.toMatch(/property you’re looking to sell/i);
    expect(out.speeches.join(" ").toLowerCase()).toMatch(/rebook|consultation/);
  });

  it("resolves a function node by tool_id when the registered name differs", async () => {
    const calls: string[] = [];
    const vm = new ConversationVm({
      flow: flowOf(
        [
          {
            id: "slots",
            type: "function",
            name: "Get Available Slots ",
            tool_id: "check_availability_cal",
            tool_type: "local",
            edges: [edge("e1", "done")],
          } as FlowNode,
          say("done", "Got times"),
        ],
        {
          tools: [
            {
              name: "check_availability",
              tool_id: "check_availability_cal",
              type: "check_availability_cal",
            },
          ],
        },
      ),
      llm: fakeLlm(),
      hooks: {
        executeTool: async (inv) => {
          calls.push(inv.toolName);
          return { ok: true, output: "{}" };
        },
      },
    });

    await drain(vm.run({ type: "begin" }));
    expect(calls).toEqual(["check_availability"]);
  });
});

describe("wait / begin silence and flex routing", () => {
  it("compiles flex_mode false onto the flow", () => {
    expect(compileFlow({ nodes: [say("a", "hi")], flex_mode: false }).flexMode).toBe(false);
    expect(compileFlow({ nodes: [say("a", "hi")] }).flexMode).toBe(true);
  });

  it("takes a timeout edge when the transport reports silence", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "wait",
          type: "conversation",
          start_speaker: "user",
          silence_timeout_ms: 8000,
          retry_count: 0,
          instruction: { type: "static_text", text: "" },
          edges: [edge("e1", "next", "timeout")],
        },
        say("next", "Still there?"),
      ]),
      llm: fakeLlm(),
    });
    const begin = await drain(vm.run({ type: "begin" }));
    expect(kinds(begin)).toEqual(["await_user"]);
    expect(begin[0]).toMatchObject({ type: "await_user", silenceTimeoutMs: 8000 });

    const after = await drain(vm.run({ type: "silence_timeout" }));
    expect(speech(after)).toEqual(["Still there?"]);
  });

  it("speaks a reminder and keeps waiting, without touching flow position", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "wait",
          type: "conversation",
          start_speaker: "user",
          silence_timeout_ms: 8000,
          retry_count: 0,
          instruction: { type: "static_text", text: "" },
          edges: [edge("e1", "next", "timeout")],
        },
        say("next", "Still there?"),
      ]),
      llm: fakeLlm(),
    });
    const begin = await drain(vm.run({ type: "begin" }));
    expect(begin.at(-1)).not.toMatchObject({ isReminderReaffirmation: true });

    const out = await drain(vm.run({ type: "reminder", text: "Are you still there?" }));
    expect(speech(out)).toEqual(["Are you still there?"]);
    expect(kinds(out)).toEqual(["speak", "await_user"]);
    // Still parked on the wait node — a reminder must not have advanced the flow.
    expect(out.at(-1)).toMatchObject({ type: "await_user", nodeId: "wait", silenceTimeoutMs: 8000 });
    // Marked as a re-affirmation, not a fresh wait — the transport must not reset the reminder
    // count or the silence-timeout clock off the back of this directive (this used to let
    // reminders re-arm themselves forever, since every nudge looked like a brand-new wait).
    expect(out.at(-1)).toMatchObject({ isReminderReaffirmation: true });
  });

  it("a stale reminder does nothing once the call has already moved past waiting on the caller", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "wait",
          type: "conversation",
          instruction: { type: "static_text", text: "Transferring you now." },
          edges: [{ id: "e1", destination_node_id: "wait", transition_condition: { type: "prompt", prompt: "n/a" } }],
        } as FlowNode,
      ]),
      llm: fakeLlm(),
    });
    await drain(vm.run({ type: "begin" }));
    // Simulate the call having been handed off to a transfer — the VM stops awaiting the caller.
    await drain(vm.run({ type: "transfer_result", ok: true }));

    // The reminder timer's tick lands after the call already left the awaiting-caller state.
    const stale = await drain(vm.run({ type: "reminder", text: "Are you still there?" }));
    expect(stale).toEqual([]);
  });

  it("retries a wait node before taking the timeout edge", async () => {
    const vm = new ConversationVm({
      flow: flowOf([
        {
          id: "wait",
          type: "conversation",
          start_speaker: "user",
          silence_timeout_ms: 4000,
          retry_count: 1,
          instruction: { type: "static_text", text: "" },
          edges: [edge("e1", "next", "timeout")],
        },
        say("next", "Moving on"),
      ]),
      llm: fakeLlm(),
    });
    await drain(vm.run({ type: "begin" }));
    const first = await drain(vm.run({ type: "silence_timeout" }));
    expect(kinds(first)).toEqual(["await_user"]);
    expect(speech(first)).toEqual([]);
    const second = await drain(vm.run({ type: "silence_timeout" }));
    expect(speech(second)).toEqual(["Moving on"]);
  });

  it("holds the greeting until begin-after-silence fires", async () => {
    const vm = new ConversationVm({
      flow: flowOf(
        [say("greet", "Hello there")],
        { begin_after_user_silence_ms: 250 },
      ),
      llm: fakeLlm(),
    });
    const begin = await drain(vm.run({ type: "begin" }));
    expect(kinds(begin)).toEqual(["await_user"]);
    expect(begin[0]).toMatchObject({ silenceTimeoutMs: 250 });
    expect(speech(begin)).toEqual([]);
    const after = await drain(vm.run({ type: "silence_timeout" }));
    expect(speech(after)).toEqual(["Hello there"]);
  });

  // Strict mode used to refuse this, which meant a node whose only edge said "user answers" paid a
  // ~1.5s classifier call every turn to confirm a tautology — and when the classifier answered
  // "none of these", the flow stayed put and re-asked a question the caller had just answered. A
  // condition that literally reads "user answers" is a real match for a real answer, so strict mode
  // takes it; what strict mode still withholds is covered in router-catch-all-routing.test.ts.
  it("takes a generic-only edge in strict flex mode without the classifier", async () => {
    const decision = await selectEdge(
      [edge("e1", "next", "user answers")],
      {
        history: [{ role: "user", content: "something long enough to look like an answer" }],
        variables: {},
        globalPrompt: "",
        flex: false,
      },
      fakeLlm({ classify: () => -1 }),
    );
    expect(decision.edge?.destination_node_id).toBe("next");
    expect(decision.method).toBe("generic_single");
  });


  it("fires timeout even when history already has a prior user line", async () => {
    const decision = await selectEdge(
      [edge("e1", "next", "timeout"), edge("e2", "other", "user said yes")],
      {
        history: [{ role: "user", content: "hello" }],
        variables: {},
        globalPrompt: "",
        silenceTimeout: true,
      },
      fakeLlm({ classify: () => 1 }),
    );
    expect(decision.edge?.destination_node_id).toBe("next");
    expect(decision.method).toBe("unconditional");
  });
});

// ─── Pre-endpoint routing ─────────────────────────────────────────────────────

/**
 * Speculative speech can hide response generation behind the caller's trailing silence, but not
 * the classifier: the agent cannot choose a line to speak until routing resolves, so that call
 * (~1.5s on the measured deployment, almost all of it network) sat on the critical path with
 * nothing overlapping it. Starting it from a stable partial moves it into the hangover.
 *
 * These assert how many times the classifier runs, because that count *is* the latency win — one
 * call per turn that starts early, never one speculative plus one real.
 */
describe("ConversationVm pre-endpoint routing", () => {
  /** Conditions naming specific values, so no heuristic can resolve them. */
  function ambiguous(): ConversationFlow {
    return flowOf([
      say("start", "Freehold or leasehold?", [
        edge("e1", "free", "if its freehold"),
        edge("e2", "lease", "if its leasehold"),
      ]),
      say("free", "Confirmed freehold."),
      say("lease", "Confirmed leasehold."),
    ]);
  }

  it("declines when a heuristic already predicts the destination", async () => {
    const llm = fakeLlm();
    const vm = new ConversationVm({
      flow: flowOf([
        say("start", "Does that sound ok?", [edge("e1", "next", "User says yes or confirms")]),
        say("next", "Great."),
      ]),
      llm,
    });
    await drain(vm.run({ type: "begin" }));

    // Routing will resolve from the same heuristic in single-digit ms — nothing to hide.
    expect(vm.beginSpeculativeRoute("yes")).toBe(false);
    expect(llm.calls.classify).toHaveLength(0);
  });

  it("starts routing for a partial that will need the classifier", async () => {
    const llm = fakeLlm();
    const vm = new ConversationVm({ flow: ambiguous(), llm });
    await drain(vm.run({ type: "begin" }));

    expect(vm.beginSpeculativeRoute("it's a free wall")).toBe(true);
    expect(llm.calls.classify).toHaveLength(1);
  });

  it("does not start a second call for the same partial", async () => {
    const llm = fakeLlm();
    const vm = new ConversationVm({ flow: ambiguous(), llm });
    await drain(vm.run({ type: "begin" }));

    vm.beginSpeculativeRoute("it's a free wall");
    vm.beginSpeculativeRoute("it's a free wall");
    expect(llm.calls.classify).toHaveLength(1);
  });

  it("adopts the speculative decision when the final transcript still matches", async () => {
    const llm = fakeLlm();
    const vm = new ConversationVm({ flow: ambiguous(), llm });
    await drain(vm.run({ type: "begin" }));
    vm.beginSpeculativeRoute("it's a free wall");
    expect(llm.calls.classify).toHaveLength(1);

    const { speeches } = await drainWithSpeech(
      vm.run({ type: "user_utterance", text: "it's a free wall." }),
    );

    // One classifier call for the whole turn, and it ran before the endpoint.
    expect(llm.calls.classify).toHaveLength(1);
    expect(speeches).toContain("Confirmed freehold.");
  });

  it("re-routes when the caller's final words diverge from the partial", async () => {
    const llm = fakeLlm();
    const vm = new ConversationVm({ flow: ambiguous(), llm });
    await drain(vm.run({ type: "begin" }));
    vm.beginSpeculativeRoute("it's a free wall");

    await drain(vm.run({ type: "user_utterance", text: "actually it is leasehold instead" }));

    // The stale decision is discarded rather than trusted.
    expect(llm.calls.classify).toHaveLength(2);
  });

  it("drops a cleared route rather than adopting it", async () => {
    const llm = fakeLlm();
    const vm = new ConversationVm({ flow: ambiguous(), llm });
    await drain(vm.run({ type: "begin" }));
    vm.beginSpeculativeRoute("it's a free wall");
    vm.clearSpeculativeRoute();

    await drain(vm.run({ type: "user_utterance", text: "it's a free wall." }));
    expect(llm.calls.classify).toHaveLength(2);
  });
});

// ─── Reading back a detail the caller has just given ──────────────────────────

describe("readback of a value given in the reply that led to it", () => {
  const readbackFlow = (mode: "static_text" | "prompt") =>
    flowOf([
      say("ask", "When was the business started?", [edge("e1", "confirm", "User responds")]),
      {
        id: "confirm",
        type: "conversation",
        name: "confirm",
        instruction: { type: mode, text: "Ok {{business_start_date}}, correct?" },
        edges: [edge("e2", "done", "User confirms yes")],
      },
      say("done", "Thanks"),
    ]);

  it("speaks a fixed readback with the value, once this turn's extraction lands", async () => {
    const llm = fakeLlm({
      extract: () => ({ business_start_date: "2023" }),
    });
    const slowExtract = llm.extract;
    llm.extract = async (...args) => {
      await new Promise((r) => setTimeout(r, 40)); // lands after routing, as it does live
      return slowExtract(...args);
    };
    const vm = new ConversationVm({ flow: readbackFlow("static_text"), llm, variableNames: ["business_start_date"] });
    await drain(vm.run({ type: "begin" }));
    const out = await drain(vm.run({ type: "user_utterance", text: "In 2023." }));
    expect(speech(out)).toEqual(["Ok 2023, correct?"]);
  });

  it("tells the model to read back what the caller just said instead of leaving a gap", async () => {
    const llm = fakeLlm({ extract: () => ({}) });
    const vm = new ConversationVm({ flow: readbackFlow("prompt"), llm, variableNames: ["business_start_date"] });
    await drain(vm.run({ type: "begin" }));
    await drain(vm.run({ type: "user_utterance", text: "In 2023." }));
    const system = String(llm.calls.generate.at(-1)?.[0]?.content ?? "");
    expect(system).toContain("business start date ({{business_start_date}})");
    expect(system).toMatch(/most recent reply already gives one of these, use what they said/);
  });
});
