import { describe, expect, it } from "vitest";

import { isCallerInterruption, madeOfAgentWords } from "@/lib/voice/barge-in.shared";

const speaking = "the bad news is, this is a cold call, however before you think I am trying to sell you a pink pony";
const previous = "hi there, my name is alfie, do you want the good news or the bad news?";
const base = { speakingLine: speaking, previousLine: previous, inOpeningGrace: false };

describe("words heard while the agent is talking", () => {
  it("stop the agent when they are the caller's", () => {
    expect(isCallerInterruption({ ...base, heard: "Sorry, I'm not interested" })).toBe(true);
    expect(isCallerInterruption({ ...base, heard: "Hang on a second" })).toBe(true);
    expect(isCallerInterruption({ ...base, heard: "Stop" })).toBe(true);
  });

  it("do not stop it when they are its own voice coming back", () => {
    expect(isCallerInterruption({ ...base, heard: "the bad news" })).toBe(false); // short echo
    expect(isCallerInterruption({ ...base, heard: "this is a cold call" })).toBe(false);
    expect(isCallerInterruption({ ...base, heard: "good news" })).toBe(false); // the line before
    expect(isCallerInterruption({ ...base, heard: "a pink pony" })).toBe(false);
  });

  it("need more than a word or two in the first moments of a line, where echo is likeliest", () => {
    expect(isCallerInterruption({ ...base, inOpeningGrace: true, heard: "Yes" })).toBe(false);
    expect(isCallerInterruption({ ...base, inOpeningGrace: true, heard: "Sorry, who is calling?" })).toBe(true);
  });

  it("ignore noise and recogniser hallucinations", () => {
    expect(isCallerInterruption({ ...base, heard: " " })).toBe(false);
    expect(isCallerInterruption({ ...base, heard: "." })).toBe(false);
    expect(isCallerInterruption({ ...base, heard: "Thank you for watching", looksLikeHallucination: true })).toBe(false);
  });

  it("judge echo by the words, ignoring case and punctuation", () => {
    expect(madeOfAgentWords("Cold call.", speaking)).toBe(true);
    expect(madeOfAgentWords("cold calls", speaking)).toBe(false);
    expect(madeOfAgentWords("anything", "")).toBe(false);
  });
});
