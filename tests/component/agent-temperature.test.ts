import { describe, expect, it } from "vitest";

import { exportAgentJson } from "@/lib/builder/export-conversation-flow";
import { defaultNodeData } from "@/lib/builder/node-registry";
import type { BuilderSettings, FlowNode } from "@/lib/builder/types";
import { resolveSpeechTemperature } from "@/lib/voice/speech-temperature.shared";

const node: FlowNode = {
  id: "start",
  type: "flowNode",
  position: { x: 0, y: 0 },
  data: { ...defaultNodeData("conversation"), isStart: true, dialogue: "Hello" },
};

function flowTemperature(settings: Partial<BuilderSettings>): unknown {
  const base = { agentName: "T", globalPrompt: "", beginMessage: "", model: "gpt-4.1", voiceId: "v", language: "en-US" };
  const out = exportAgentJson([node], [], { ...base, ...settings } as BuilderSettings) as {
    conversationFlow: { model_temperature?: unknown };
  };
  return out.conversationFlow.model_temperature;
}

describe("the builder's Temperature slider", () => {
  it("is what the exported flow carries (it used to go out as 0)", () => {
    expect(flowTemperature({ temperature: 0.6 })).toBe(0.6);
  });

  it("wins over an imported flow's original value", () => {
    expect(flowTemperature({ temperature: 0.8, rawConversationFlow: { model_temperature: 0.2 } } as never)).toBe(0.8);
  });

  it("is kept within Retell's 0–1 range in the export", () => {
    expect(flowTemperature({ temperature: 1.4 })).toBe(1);
  });

  it("leaves the old behaviour when it was never set", () => {
    expect(flowTemperature({ temperature: undefined } as never)).toBe(0);
    expect(flowTemperature({ temperature: undefined, rawConversationFlow: { model_temperature: 0.24 } } as never)).toBe(0.24);
  });
});

describe("the reply temperature on WEBEE Native calls", () => {
  it("takes the slider first, with its full 0–2 range", () => {
    expect(resolveSpeechTemperature({ temperature: 0.6 }, 0)).toBe(0.6);
    expect(resolveSpeechTemperature({ temperature: 1.4 }, 0)).toBe(1.4);
    expect(resolveSpeechTemperature({ temperature: 5 })).toBe(2);
  });

  it("falls back to the flow's value, then to the engine's own default", () => {
    expect(resolveSpeechTemperature({}, 0.3)).toBe(0.3);
    expect(resolveSpeechTemperature({ temperature: "hot" }, undefined)).toBeUndefined();
    expect(resolveSpeechTemperature(null)).toBeUndefined();
  });
});
