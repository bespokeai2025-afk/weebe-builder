import { afterEach, describe, expect, it, vi } from "vitest";

import {
  activeCallCount,
  drainActiveCalls,
  isVoiceDraining,
  registerActiveCall,
  resetActiveCallsForTests,
  trackCallFinishing,
  unregisterActiveCall,
} from "@/lib/voice/lifecycle/active-calls";
import { NativeCallLifecycle } from "@/lib/voice/lifecycle/call-lifecycle";
import { voiceShutdownDrainMs } from "@/lib/voice/engine-config.shared";

afterEach(() => {
  resetActiveCallsForTests();
  vi.unstubAllEnvs();
});

describe("shutdown drain", () => {
  it("waits for a live call that ends by itself, then reports it finished", async () => {
    registerActiveCall({ callId: "a", end: async () => {} });
    setTimeout(() => unregisterActiveCall("a"), 30);
    const r = await drainActiveCalls({ drainMs: 2_000, finalizeMs: 500, pollMs: 5 });
    expect(r).toEqual({ endedNaturally: 1, forcedEnd: 0, unsaved: 0 });
    expect(isVoiceDraining()).toBe(true);
  });

  it("ends calls still running when the drain time is up, as a server restart, and waits for them to save", async () => {
    const saved: string[] = [];
    const end = vi.fn(async (reason: string) => {
      unregisterActiveCall("b");
      await new Promise((r) => setTimeout(r, 20));
      saved.push(reason);
    });
    registerActiveCall({ callId: "b", end });
    const r = await drainActiveCalls({ drainMs: 20, finalizeMs: 1_000, pollMs: 5 });
    expect(end).toHaveBeenCalledWith("server_restart");
    expect(saved).toEqual(["server_restart"]);
    expect(r).toMatchObject({ forcedEnd: 1, unsaved: 0 });
  });

  it("waits for calls that ended just before shutdown to finish saving", async () => {
    let done = false;
    trackCallFinishing(new Promise<void>((r) => setTimeout(() => ((done = true), r()), 30)));
    const r = await drainActiveCalls({ drainMs: 0, finalizeMs: 1_000, pollMs: 5 });
    expect(done).toBe(true);
    expect(r.unsaved).toBe(0);
  });

  it("gives up waiting on a save that hangs, and says so", async () => {
    trackCallFinishing(new Promise(() => {}));
    const r = await drainActiveCalls({ drainMs: 0, finalizeMs: 30, pollMs: 5 });
    expect(r.unsaved).toBe(1);
  });
});

describe("a call's lifecycle", () => {
  const make = () => {
    const emit = vi.fn(async () => ({ ok: true }));
    const lc = new NativeCallLifecycle(
      { callId: "call-1", agentId: "agent-1", callType: "web_call", direction: "outbound", fromNumber: "web", toNumber: "web:test" } as never,
      { emit, analyze: async () => ({ call_summary: "s" }) } as never,
    );
    return { lc, emit };
  };

  it("is live from start until it ends, and ending saves with the given reason", async () => {
    const { lc, emit } = make();
    lc.started();
    expect(activeCallCount()).toBe(1);
    lc.addTurn("user", "I need a plasterer");
    const r = await drainActiveCalls({ drainMs: 0, finalizeMs: 1_000, pollMs: 5 });
    expect(r.forcedEnd).toBe(1);
    expect(activeCallCount()).toBe(0);
    const events = emit.mock.calls.map((c) => (c[0] as { event: string; call: { disconnection_reason?: string } }));
    expect(events.map((e) => e.event)).toEqual(["call_started", "call_ended", "call_analyzed"]);
    expect(events[1]!.call.disconnection_reason).toBe("server_restart");
  });

  it("stops being live when it fails", async () => {
    const { lc } = make();
    lc.started();
    await lc.failed("error_unknown");
    expect(activeCallCount()).toBe(0);
  });
});

describe("drain time", () => {
  it("follows the host's stop grace period, leaving time to save", () => {
    vi.stubEnv("RAILWAY_DEPLOYMENT_DRAINING_SECONDS", "300");
    expect(voiceShutdownDrainMs()).toBe(300_000 - 20_000 - 5_000);
    vi.stubEnv("WEBEE_VOICE_SHUTDOWN_DRAIN_MS", "60000");
    expect(voiceShutdownDrainMs()).toBe(60_000);
  });
});
