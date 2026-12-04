/**
 * The calls this server process is running right now, so a shutdown can wait for them.
 *
 * A deploy replaces the server process. Before this, the old process died the moment it was told
 * to stop: every live call dropped mid-sentence, and because a call's transcript and analysis are
 * only saved when it ends, those calls were left "in progress" forever with nothing saved.
 *
 * Each call registers when its media path is up and unregisters when it ends. On shutdown the
 * server stops taking new calls, lets these finish, and ends any still running once the drain time
 * is up — `ended("server_restart")` — which saves their transcript, recording and analysis.
 *
 * Relative imports only (reachable from vite.config.ts).
 */
import type { DisconnectionReason } from "./types";

export interface ActiveCall {
  callId: string;
  /** End the call now, saving what it has. Idempotent. */
  end: (reason: DisconnectionReason) => Promise<void>;
}

const live = new Map<string, ActiveCall>();
/** End-of-call work in flight (saving the transcript, analysis, recording upload). */
const finishing = new Set<Promise<unknown>>();
let draining = false;

export function registerActiveCall(call: ActiveCall): void {
  live.set(call.callId, call);
}

export function unregisterActiveCall(callId: string): void {
  live.delete(callId);
}

/** Track a call's end-of-call work so shutdown can wait for it to be saved. */
export function trackCallFinishing<T>(work: Promise<T>): Promise<T> {
  finishing.add(work);
  const done = () => finishing.delete(work);
  work.then(done, done);
  return work;
}

export function activeCallIds(): Set<string> {
  return new Set(live.keys());
}

export function activeCallCount(): number {
  return live.size;
}

export function finishingCallCount(): number {
  return finishing.size;
}

/** True once shutdown has begun: no new calls should start on this process. */
export function isVoiceDraining(): boolean {
  return draining;
}

export interface DrainOptions {
  /** Longest to wait for live calls to end by themselves. */
  drainMs: number;
  /** Longest to wait for ended calls to finish saving. */
  finalizeMs: number;
  pollMs?: number;
  log?: (line: string) => void;
}

export interface DrainResult {
  endedNaturally: number;
  forcedEnd: number;
  unsaved: number;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function settleWithin(works: Promise<unknown>[], ms: number): Promise<boolean> {
  if (!works.length) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ms);
  });
  const all = Promise.allSettled(works).then(() => true as const);
  const ok = await Promise.race([all, timedOut]);
  if (timer) clearTimeout(timer);
  return ok;
}

/**
 * Stop taking calls, let live ones finish within `drainMs`, end the rest, and wait for every
 * ended call to be saved (within `finalizeMs`).
 */
export async function drainActiveCalls(opts: DrainOptions): Promise<DrainResult> {
  const log = opts.log ?? (() => {});
  const poll = opts.pollMs ?? 1_000;
  draining = true;

  const startCount = live.size;
  const deadline = Date.now() + opts.drainMs;
  let lastLogged = -1;
  while (live.size > 0 && Date.now() < deadline) {
    if (live.size !== lastLogged) {
      lastLogged = live.size;
      log(`waiting for ${live.size} live call(s) to finish (up to ${Math.round((deadline - Date.now()) / 1000)}s)`);
    }
    await wait(Math.min(poll, Math.max(0, deadline - Date.now())));
  }

  const remaining = [...live.values()];
  const endedNaturally = startCount - remaining.length;
  if (remaining.length) {
    log(`ending ${remaining.length} call(s) still running: ${remaining.map((c) => c.callId).join(", ")}`);
    for (const call of remaining) {
      // end() registers its own finishing work; a throw must not stop the others being saved.
      try {
        trackCallFinishing(call.end("server_restart"));
      } catch (err) {
        log(`could not end call ${call.callId}: ${(err as Error).message}`);
      }
    }
  }

  const saved = await settleWithin([...finishing], opts.finalizeMs);
  const unsaved = saved ? 0 : finishing.size;
  if (unsaved) log(`${unsaved} call(s) were still saving when the finalize time ran out`);
  return { endedNaturally, forcedEnd: remaining.length, unsaved };
}

/** Test seam: forget all state. */
export function resetActiveCallsForTests(): void {
  live.clear();
  finishing.clear();
  draining = false;
}
