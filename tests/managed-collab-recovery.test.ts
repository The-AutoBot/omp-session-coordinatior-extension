import { expect, spyOn, test } from "bun:test";
import { type as arkType } from "@oh-my-pi/omptype";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ServerWebSocket } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sessionBusExtension from "../src/extension/index";
import * as registry from "../src/extension/collab-registry";
import { ManagedHistorySource } from "../src/extension/managed-history-source";
import { clientFrameSchema, type ClientFrame } from "../src/shared/protocol";

class Clock {
  private next = 0;
  readonly active = new Map<number, { callback: () => void; delay: number; repeat: boolean }>();
  setTimeout(callback: () => void, delay: number) { const id = ++this.next; this.active.set(id, { callback, delay, repeat: false }); return id; }
  setInterval(callback: () => void, delay: number) { const id = ++this.next; this.active.set(id, { callback, delay, repeat: true }); return id; }
  clearTimer(id: number) { this.active.delete(id); }
  fire(delay: number) { for (const [id, timer] of [...this.active]) if (timer.delay === delay) { if (!timer.repeat) this.active.delete(id); timer.callback(); } }
}
async function until(predicate: () => boolean | Promise<boolean>) {
  const end = performance.now() + 3000;
  while (!await predicate()) { if (performance.now() > end) throw Error("Managed recovery fixture deadline"); await Bun.sleep(5); }
}
type Automatic = { hostState: string; publicationState: string; recovering: boolean; retryAttempt: number; lastErrorCode?: string };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "managed-recovery-"));
  const clock = new Clock(), frames: ClientFrame[] = [], peers: ServerWebSocket<undefined>[] = [];
  const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
  const logs: unknown[][] = [];
  let tool: { execute(id: string, params: { action: string }, signal: AbortSignal): Promise<{ details: { automaticCollab: Automatic } }> };
  let sessionId = "managed-recovery-one", starts = 0;
  let failure: registry.RegistryErrorCode | null = "collab-registry-timeout";
  let ready: boolean | Promise<boolean> = false;
  const nativeLink = `https://collab.example.test/#ws://127.0.0.1:47753/r/fixture-room.${"a".repeat(64)}`;
  const server = Bun.serve<undefined>({ hostname: "127.0.0.1", port: 0,
    fetch(request, server) { if (server.upgrade(request)) return; return new Response(null, { status: 400 }); },
    websocket: { open(peer) { peers.push(peer); }, message(peer, data) {
      const frame = clientFrameSchema.parse(JSON.parse(String(data))); frames.push(frame);
      if (frame.type === "register") peer.send(JSON.stringify({ type: "registered", sessionId: frame.session.sessionId, coordinator: false }));
      if (frame.type === "list") peer.send(JSON.stringify({ type: "sessions", requestId: frame.requestId, sessions: [] }));
      if (frame.type === "room_update") peer.send(JSON.stringify({ type: "room_updated", requestId: frame.requestId }));
    } },
  });
  const environment = { PI_CONFIG_DIR: root, OMP_SESSION_AUTO_COLLAB: "1", OMP_SESSION_BUS_ENDPOINT: `ws://127.0.0.1:${server.port}/bus`,
    OMP_SESSION_BUS_MACHINE_KEY: "owned-managed-recovery-fixture-key-0001", OMP_SESSION_BUS_PC_ID: "owned", OMP_SESSION_BUS_ROLE: "participant", OMP_SESSION_BUS_NAME: "Recovery fixture", OMP_SESSION_BUS_DASHBOARD_URL: undefined };
  const prior = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(environment)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  const discovery = spyOn(registry, "discoverLocalCollabRoom").mockImplementation(async () => {
    if (failure) throw new registry.RegistryCommandError(failure);
    return { host: { instanceId: "fixture-host", generation: 1, sessionId, connected: true, access: "control", inputRequired: false }, url: nativeLink };
  });
  const start = spyOn(ManagedHistorySource.prototype, "start").mockImplementation(async () => { starts++; return await ready; });
  const pi = { arktype: arkType,
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) { const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); },
    registerCommand() {}, registerTool(value: { name: string }) { if (value.name === "session_bus") tool = value as unknown as typeof tool; },
    logger: { info(...values: unknown[]) { logs.push(values); }, warn(...values: unknown[]) { logs.push(values); }, debug(...values: unknown[]) { logs.push(values); } },
  } as unknown as ExtensionAPI;
  const context = () => ({ mode: "tui", hasUI: true, cwd: "/owned", isIdle: () => true, agent: { kind: "main" },
    sessionManager: { getSessionId: () => sessionId, getSessionName: () => "Recovery fixture", getHeader: () => ({ titleSource: "user" }), getEntries: () => [], getBranch: () => [], getSessionFile: () => undefined },
    ui: { notify() {} }, setTimeout: (callback: () => void, delay: number) => clock.setTimeout(callback, delay),
    setInterval: (callback: () => void, delay: number) => clock.setInterval(callback, delay), clearTimer: (timer: number) => clock.clearTimer(timer),
  } as unknown as ExtensionContext);
  let ctx = context();
  const emit = async (name: string) => { for (const handler of handlers.get(name) ?? []) await handler({}, ctx); };
  const status = async () => (await tool!.execute("status", { action: "status" }, new AbortController().signal)).details.automaticCollab;
  sessionBusExtension(pi);
  await emit("session_start");
  await until(() => frames.some(frame => frame.type === "collab_status"));
  clock.fire(0);
  await until(async () => (await status()).lastErrorCode === "collab-registry-timeout");
  return { clock, frames, logs, status, nativeLink,
    get starts() { return starts; },
    set ready(value: boolean | Promise<boolean>) { ready = value; },
    set failure(value: registry.RegistryErrorCode | null) { failure = value; },
    async barrier() { await tool!.execute("list", { action: "list" }, new AbortController().signal); },
    async rebind() { sessionId = "managed-recovery-successor"; ctx = context(); await emit("session_switch"); await until(() => frames.some(frame => frame.type === "register" && frame.session.sessionId === sessionId)); clock.fire(0); },
    async dispose() { await emit("session_shutdown"); start.mockRestore(); discovery.mockRestore(); for (const [key, value] of prior) if (value === undefined) delete process.env[key]; else process.env[key] = value; for (const peer of peers) peer.close(); await server.stop(true); await rm(root, { recursive: true, force: true }); },
  };
}

test("managed success retires stale registry failure without publishing a private legacy room", async () => {
  const f = await fixture();
  try {
    const failed = await f.status(); expect(failed.retryAttempt).toBe(1);
    f.failure = null; f.ready = false; f.clock.fire(250);
    await until(() => f.starts === 1); await f.barrier();
    expect(await f.status()).toMatchObject({ recovering: true, retryAttempt: 1, lastErrorCode: "collab-registry-timeout" });
    f.ready = true; f.clock.fire(3000); f.clock.fire(0);
    await until(async () => (await f.status()).hostState === "ready"); await f.barrier();
    const recovered = await f.status();
    expect(recovered).toMatchObject({ hostState: "ready", publicationState: "none", recovering: false, retryAttempt: 0 });
    expect(recovered.lastErrorCode).toBeUndefined();
    expect(f.frames.filter(frame => frame.type === "collab_status").at(-1)).toMatchObject({ status: { hostState: "ready", publicationState: "none", recoveryState: "idle", errorCode: null } });
    expect(f.logs.filter(values => values[0] === "automatic_collab_recovered")).toHaveLength(1);
    expect(JSON.stringify(f.frames)).not.toContain(f.nativeLink);
    expect(f.frames.some(frame => frame.type === "room_update" && frame.room !== null)).toBe(false);
  } finally { await f.dispose(); }
});

test("an earlier managed success cannot retire a successor session's failure", async () => {
  const f = await fixture(), deferred = Promise.withResolvers<boolean>();
  try {
    f.failure = null; f.ready = deferred.promise; f.clock.fire(250); await until(() => f.starts === 1);
    f.failure = "collab-registry-nonzero-exit"; await f.rebind();
    await until(async () => (await f.status()).lastErrorCode === "collab-registry-nonzero-exit");
    deferred.resolve(true); await f.barrier();
    expect(await f.status()).toMatchObject({ recovering: true, retryAttempt: 1, lastErrorCode: "collab-registry-nonzero-exit" });
    expect(f.logs.filter(values => values[0] === "automatic_collab_recovered")).toHaveLength(0);
  } finally { deferred.resolve(false); await f.dispose(); }
});
