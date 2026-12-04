/**
 * Mounts every voice WebSocket relay onto a Node HTTP server.
 *
 * The point of this module is that it takes a plain `http.Server`, so the exact
 * same relays run in both environments:
 *   - dev:  the Vite plugin passes `server.httpServer`
 *   - prod: an srvx plugin passes `server.node.server` (see scripts/prod-entry.mjs)
 *
 * Before this existed the relays were defined inside Vite `configureServer`
 * hooks, which never run in production — so HyperStream and telephony calls had
 * no WebSocket endpoint at all once deployed.
 */
import type { Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import type { IncomingMessage } from "node:http";
import { WebSocketServer } from "ws";
import { registerLocalHttpServer } from "../lifecycle/webhook";
import { activeCallIds, drainActiveCalls, isVoiceDraining } from "../lifecycle/active-calls";
import {
  staleCallSweepIntervalMs,
  voiceShutdownDrainMs,
  voiceShutdownFinalizeMs,
} from "../engine-config.shared";
import { cascadeRoute } from "./cascade.gateway";
import { frejunRoute } from "./frejun.gateway";
import { hyperStreamRoute } from "./hyperstream.gateway";
import { telephonyRoute } from "./telephony.gateway";
import type { VoiceGatewayRoute } from "./types";

export const VOICE_GATEWAY_ROUTES: VoiceGatewayRoute[] = [
  hyperStreamRoute,
  cascadeRoute,
  telephonyRoute,
  frejunRoute,
];

export interface MountOptions {
  /** Port the app is listening on, used to build the internal base URL. */
  port?: number;
  routes?: VoiceGatewayRoute[];
  /**
   * Production only: this module owns process shutdown and error handling (see
   * installVoiceShutdown) and runs the stale-call sweep itself. Off in dev, where Vite owns them.
   */
  production?: boolean;
}

/** Marker so repeated mounts (dev server restarts) don't stack listeners. */
const MOUNTED = Symbol.for("webee.voiceGatewayMounted");
const GUARDED = Symbol.for("webee.voiceProcessGuards");

/**
 * Keep one call's error from killing every call.
 *
 * Voice calls run in the same Node process as the web app, and nothing handled errors that escape
 * a call's code: on Node 15+ a single unhandled promise rejection (there are dozens of
 * fire-and-forget lifecycle/finalise promises) or a throw inside a WebSocket event handler exits
 * the process. Every live call then dropped at once, and nginx answered "502 Bad Gateway" —
 * including the post-call analysis request — until systemd restarted the service.
 *
 * These log the full error (so the real bug is visible in `journalctl -u webespoke`) and keep the
 * server running.
 */
export function installVoiceProcessGuards(takeOver = false): void {
  const proc = process as NodeJS.Process & { [GUARDED]?: boolean };
  if (proc[GUARDED]) return;
  proc[GUARDED] = true;
  // srvx's production server installs handlers that call process.exit(1) on any stray error, which
  // made these guards pointless: both ran, and the exit dropped every live call anyway.
  if (takeOver) {
    process.removeAllListeners("unhandledRejection");
    process.removeAllListeners("uncaughtException");
  }
  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    console.error(`[process] unhandled promise rejection (kept running): ${err.stack ?? err.message}`);
  });
  process.on("uncaughtException", (err) => {
    console.error(`[process] uncaught exception (kept running): ${err.stack ?? err.message}`);
  });
}

/** Base URL for server-to-server calls back into this app. */
function resolveInternalBase(port: number): string {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL;
  if (process.env.REPLIT_DEV_DOMAIN) return `https://${process.env.REPLIT_DEV_DOMAIN}`;
  return `http://localhost:${port}`;
}

function rejectUpgrade(socket: Duplex, status: string, body: string): void {
  socket.write(
    `HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

/**
 * Attach the voice relays. Returns the routes that were mounted.
 *
 * Safe to call more than once on the same server: the second call is a no-op.
 */
export function mountVoiceGateways(
  httpServer: HttpServer,
  options: MountOptions = {},
): VoiceGatewayRoute[] {
  const target = httpServer as HttpServer & { [MOUNTED]?: boolean };
  if (target[MOUNTED]) return [];
  target[MOUNTED] = true;
  installVoiceProcessGuards(options.production === true);
  if (options.production) {
    installVoiceShutdown(httpServer);
    startStaleCallSweep();
  }

  const routes = options.routes ?? VOICE_GATEWAY_ROUTES;

  // Resolve the real port once listening, so the internal base URL is correct
  // even when the port was 0 or reassigned.
  let port = options.port ?? 0;
  const readPort = () => {
    const addr = httpServer.address();
    if (addr && typeof addr === "object" && "port" in addr) {
      port = (addr as { port: number }).port;
    }
  };
  if (httpServer.listening) readPort();
  else httpServer.once("listening", readPort);

  // Lifecycle events are POSTed back into this same app, so the emitter needs to
  // know which port to reach. Loopback beats the public hostname here: it cannot
  // be broken by proxy or TLS config, and in a sandbox the public name often does
  // not resolve from inside the box.
  registerLocalHttpServer(httpServer);

  // One WebSocketServer for all routes: it only performs the handshake, so
  // there is no per-route state to keep separate.
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return; // Not ours to reject — another listener may handle it.
    }

    for (const route of routes) {
      const params = route.match(url.pathname);
      if (!params) continue;

      // Shutting down: the platform is already sending new traffic to the replacement server.
      if (isVoiceDraining()) {
        rejectUpgrade(socket, "503 Service Unavailable", "Server restarting — please call again.");
        return;
      }

      try {
        const problem = route.preflight?.(url) ?? null;
        if (problem) {
          console.error(`[voice-gateway] ${route.name} rejected upgrade: ${problem}`);
          rejectUpgrade(socket, "503 Service Unavailable", problem);
          return;
        }

        // Must stay synchronous: awaiting here makes reverse proxies (Replit,
        // nginx) drop the socket before the handshake completes.
        wss.handleUpgrade(req, socket, head, (ws) => {
          try {
            route.onConnection(ws, {
              url,
              params,
              internalBaseUrl: () => resolveInternalBase(port),
            });
          } catch (err) {
            console.error(`[voice-gateway] ${route.name} connection error:`, err);
            ws.close(1011, "gateway error");
          }
        });
      } catch (err) {
        console.error(`[voice-gateway] ${route.name} upgrade error:`, err);
        socket.destroy();
      }
      return;
    }

    // No route matched: leave the socket alone. Vite's HMR listener and any
    // other consumer must still get their chance to handle it.
  });

  console.log(
    `[voice-gateway] mounted ${routes.length} routes: ${routes.map((r) => r.name).join(", ")}`,
  );
  return routes;
}

const SHUTDOWN = Symbol.for("webee.voiceShutdownInstalled");

/**
 * Graceful shutdown for deploys.
 *
 * When the host stops this process (SIGTERM on a deploy), take no new calls, let live calls finish,
 * end and save any still running when the drain time is up, then close the server and exit.
 *
 * The HTTP listener stays open until calls are saved: a call's end-of-call events are delivered to
 * this same server over loopback (lifecycle/webhook.ts), so closing it first — which srvx's own
 * shutdown does immediately — is what left calls stuck "in progress" with nothing saved. srvx's
 * handlers are therefore replaced, not added to.
 */
export function installVoiceShutdown(httpServer: HttpServer): void {
  const proc = process as NodeJS.Process & { [SHUTDOWN]?: boolean };
  if (proc[SHUTDOWN]) return;
  proc[SHUTDOWN] = true;
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("SIGINT");

  let stopping = false;
  const log = (line: string) => console.log(`[voice-shutdown] ${line}`);

  const shutdown = async (signal: NodeJS.Signals) => {
    if (stopping) {
      // A second signal (Ctrl+C twice, or the host losing patience) means stop now.
      log(`${signal} again — exiting immediately`);
      process.exit(1);
    }
    stopping = true;
    const drainMs = voiceShutdownDrainMs();
    const finalizeMs = voiceShutdownFinalizeMs();
    log(`${signal} received — no new calls; draining for up to ${Math.round(drainMs / 1000)}s`);
    try {
      const r = await drainActiveCalls({ drainMs, finalizeMs, log });
      log(`calls finished=${r.endedNaturally} ended-by-shutdown=${r.forcedEnd} unsaved=${r.unsaved}`);
    } catch (err) {
      log(`drain failed: ${(err as Error).message}`);
    }
    const closed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
    httpServer.closeAllConnections?.();
    await Promise.race([closed, new Promise((r) => setTimeout(r, 3_000))]);
    log("exiting");
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

/**
 * Close off calls a dead process left "in progress". Runs in the server itself so it doesn't
 * depend on an external cron reaching the right host.
 */
function startStaleCallSweep(): void {
  const interval = staleCallSweepIntervalMs();
  const run = async () => {
    try {
      const [{ sweepStaleNativeCalls }, { makeSupabaseAdmin }] = await Promise.all([
        import("../lifecycle/stale-call-sweep.server"),
        import("./telephony-core"),
      ]);
      const r = await sweepStaleNativeCalls(makeSupabaseAdmin(), Date.now(), activeCallIds());
      if (r.closed) console.log(`[stale-call-sweep] closed=${r.closed} calls=${r.callIds.join(",")}`);
    } catch (err) {
      console.error(`[stale-call-sweep] failed: ${(err as Error).message}`);
    }
  };
  // The first pass waits one interval: a previous process may still be draining its calls.
  const timer = setInterval(() => void run(), interval);
  timer.unref?.();
}
