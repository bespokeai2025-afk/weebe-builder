import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

/**
 * A stand-in for Cartesia's socket. Each audio frame carries one marker letter; on "finalize" it
 * replies with the letters it received since the last finalize — so audio sent twice shows up as a
 * doubled letter, the way the real recogniser returned "Bad news. Bad news.".
 */
const sockets: FakeSocket[] = [];
class FakeSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 1;
  heard = "";
  /** Set to hold the reply to the next finalize until `release()` is called. */
  hold = false;
  private held: (() => void) | null = null;
  constructor() {
    super();
    sockets.push(this);
    setTimeout(() => this.emit("open"), 0);
  }
  send(data: unknown) {
    if (Buffer.isBuffer(data)) {
      this.heard += data.toString("latin1");
      return;
    }
    if (data === "finalize") {
      const text = this.heard;
      this.heard = "";
      const reply = () => {
        if (text) this.emit("message", Buffer.from(JSON.stringify({ type: "transcript", is_final: true, text })));
        this.emit("message", Buffer.from(JSON.stringify({ type: "flush_done" })));
      };
      if (this.hold) this.held = reply;
      else setTimeout(reply, 0);
    }
  }
  release() {
    const r = this.held;
    this.held = null;
    this.hold = false;
    r?.();
  }
  /** The recogniser finishing a segment on its own, with no finalize asked for. */
  finishSegmentUnprompted(text: string) {
    this.emit("message", Buffer.from(JSON.stringify({ type: "transcript", is_final: true, text })));
  }
  ping() {}
  terminate() {}
  close() {
    this.readyState = 3;
  }
}

vi.mock("ws", () => ({ WebSocket: FakeSocket }));

const frame = (letter: string) => Buffer.from(letter, "latin1");

async function openSession() {
  const { CartesiaSttProvider } = await import("@/lib/voice/stt/cartesia");
  const session = await new CartesiaSttProvider("test-key").open({ sampleRate: 24_000 });
  return { session, socket: sockets[sockets.length - 1] };
}

describe("a burst streamed while the previous burst's finalize is still out", () => {
  it("is not sent to the recogniser a second time", async () => {
    const { session, socket } = await openSession();

    session.push(frame("A")); // burst 1, streamed live
    socket.hold = true;
    const first = session.finalizeUtterance([frame("A")]);
    await new Promise((r) => setTimeout(r, 0));

    session.push(frame("B")); // the caller carries on before burst 1's transcript is back
    socket.release();
    expect(await first).toBe("A");

    // Burst 2 was streamed live; its finalize must not re-send it.
    expect(await session.finalizeUtterance([frame("B")])).toBe("B");
    session.close();
  });

  it("still sends a burst's audio when none of it was streamed (after a reconnect)", async () => {
    const { session } = await openSession();
    expect(await session.finalizeUtterance([frame("C"), frame("D")])).toBe("CD");
    session.close();
  });

  it("does not let re-sent audio stand in for the next burst", async () => {
    const { session } = await openSession();
    expect(await session.finalizeUtterance([frame("E")])).toBe("E"); // re-sent, not streamed
    // Nothing of the next burst was streamed either, so its audio must still be sent.
    expect(await session.finalizeUtterance([frame("F")])).toBe("F");
    session.close();
  });
});

describe("words heard with no caller turn open", () => {
  it("can be taken out, and are not added to the next turn", async () => {
    const { session, socket } = await openSession();
    socket.finishSegmentUnprompted("Bad news.");
    expect(session.takeUnclaimedText?.()).toBe("Bad news.");

    session.push(frame("G"));
    expect(await session.finalizeUtterance([frame("G")])).toBe("G");
    session.close();
  });

  it("are left for a finalize that is already waiting for them", async () => {
    const { session, socket } = await openSession();
    session.push(frame("H"));
    socket.hold = true;
    const pending = session.finalizeUtterance([frame("H")]);
    await new Promise((r) => setTimeout(r, 0));
    expect(session.takeUnclaimedText?.()).toBe("");
    socket.release();
    expect(await pending).toBe("H");
    session.close();
  });
});
