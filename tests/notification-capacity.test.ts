import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { type as arkType } from "@oh-my-pi/omptype";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import sessionBusExtension from "../src/extension/index";
import { SessionBusClient, type ManagedTimers, safeSessionBusErrorCode } from "../src/extension/session-bus-client";
import { clientFrameSchema, serverFrameSchema, NOTIFICATION_CAPACITY_ERROR_CODE, type ClientFrame } from "../src/shared/protocol";

class Clock implements ManagedTimers<number> {
  next = 0;
  active = new Map<number, { callback: () => void; delay: number; repeat?: boolean }>();
  setTimeout(callback: () => void, delay: number) { const id = ++this.next; this.active.set(id, { callback, delay }); return id; }
  setInterval(callback: () => void, delay: number) { const id = ++this.next; this.active.set(id, { callback, delay, repeat: true }); return id; }
  clearTimer(id: number) { this.active.delete(id); }
  fire(delay: number) {
    for (const [id, timer] of [...this.active]) if (timer.delay === delay) { if (!timer.repeat) this.active.delete(id); timer.callback(); }
  }
}
async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 3_000;
  while (!await predicate()) {
    if (performance.now() >= deadline) throw new Error("Capacity fixture deadline");
    // Real WebSocket I/O is not advanced by the injected client clock; poll only an observed condition.
    await Bun.sleep(5);
  }
}
function fixture() {
  const clock = new Clock();
  const received: ClientFrame[] = [];
  const peers: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) { if (server.upgrade(request)) return; return new Response(null, { status: 400 }); },
    websocket: {
      open(socket) { peers.push(socket); },
      message(socket, data) {
        const frame = clientFrameSchema.parse(JSON.parse(String(data)));
        received.push(frame);
        if (frame.type === "register") socket.send(JSON.stringify({ type: "registered", sessionId: frame.session.sessionId, coordinator: false }));
        if (frame.type === "list") socket.send(JSON.stringify({ type: "sessions", requestId: frame.requestId, sessions: [] }));
      },
    },
  });
  const client = new SessionBusClient({
    url: `ws://127.0.0.1:${server.port}/bus`, machineKey: "owned-capacity-test-machine-key-0001",
    session: { pcId: "owned", sessionId: "capacity-test", instanceId: crypto.randomUUID(), name: "Owned", cwd: "/owned", role: "participant", idle: true },
    allowSteer: false, onInboundMessage() {}, timers: clock,
  });
  return {
    client, clock, peers,
    publications() { return received.filter((frame): frame is Extract<ClientFrame, { type: "terminal_notification" }> => frame.type === "terminal_notification"); },
    send(frame: unknown) { peers.at(-1)!.send(JSON.stringify(serverFrameSchema.parse(frame))); },
    async start() { client.start(); await until(() => client.getStatus().state === "registered"); },
    url: `ws://127.0.0.1:${server.port}/bus`,
    async dispose() { client.shutdown(); for (const peer of peers) peer.close(); await server.stop(true); },
  };
}

test("capacity rejection retains only the rejected intent without disconnect, replay storm or false ACK", async () => {
  const f = fixture();
  const id = crypto.randomUUID(), other = crypto.randomUUID();
  const context = { turnNumber: 1, durationMs: 20, outcome: "stop" as const };
  try {
    await f.start();
    f.client.sendTerminalNotification(id, "completed", context);
    context.durationMs = 99;
    await until(() => f.publications().length === 1);
    const original = f.publications()[0]!;
    f.send({ type: "error", requestId: crypto.randomUUID(), code: NOTIFICATION_CAPACITY_ERROR_CODE, message: "Unread notification capacity reached." });
    await f.client.listSessions();
    expect(f.client.getTerminalNotificationRejection(id)).toBeUndefined();
    f.send({ type: "error", requestId: original.requestId, code: NOTIFICATION_CAPACITY_ERROR_CODE, message: "Unread notification capacity reached." });
    await until(() => f.client.getTerminalNotificationRejection(id) === NOTIFICATION_CAPACITY_ERROR_CODE);
    expect(f.client.getStatus().state).toBe("registered");
    expect(safeSessionBusErrorCode(f.client.getStatus().lastErrorCode)).toBe(NOTIFICATION_CAPACITY_ERROR_CODE);
    expect(() => f.client.sendTerminalNotification(id, "completed", context)).toThrow("notification-payload-mismatch");
    expect(f.client.getTerminalNotificationRejection(id)).toBe(NOTIFICATION_CAPACITY_ERROR_CODE);
    // A late ACK for the rejected attempt cannot release its fence.
    f.send({ type: "notification_accepted", requestId: original.requestId, notificationId: id });
    f.client.sendTerminalNotification(other, "completed");
    await until(() => f.publications().length === 2);
    const unrelated = f.publications()[1]!;
    f.send({ type: "notification_accepted", requestId: unrelated.requestId, notificationId: other });
    await f.client.listSessions();
    expect(f.client.getTerminalNotificationRejection(id)).toBe(NOTIFICATION_CAPACITY_ERROR_CODE);
    expect(f.publications().length).toBe(2);
    f.peers.at(-1)!.close();
    await until(() => f.client.getStatus().state === "disconnected");
    f.clock.fire(250);
    await until(() => f.client.getStatus().state === "registered");
    await f.client.listSessions();
    expect(f.publications().length).toBe(2);
    expect(f.client.getTerminalNotificationRejection(id)).toBe(NOTIFICATION_CAPACITY_ERROR_CODE);
    f.client.sendTerminalNotification(id.toUpperCase(), "completed", { outcome: "stop", durationMs: 20, turnNumber: 1 });
    await until(() => f.publications().length === 3);
    const retry = f.publications()[2]!;
    expect(retry.notificationId).toBe(id);
    expect(retry.context).toEqual(original.context);
    expect(retry.requestId).not.toBe(original.requestId);
    f.send({ type: "notification_accepted", requestId: retry.requestId, notificationId: other });
    await f.client.listSessions();
    f.send({ type: "notification_accepted", requestId: retry.requestId, notificationId: id });
    await f.client.listSessions();
    f.peers.at(-1)!.close();
    await until(() => f.client.getStatus().state === "disconnected");
    f.clock.fire(250);
    await until(() => f.client.getStatus().state === "registered");
    await f.client.listSessions();
    expect(f.publications().length).toBe(3);
    expect(f.client.getTerminalNotificationRejection(id)).toBeUndefined();
  } finally { await f.dispose(); }
});

test("legacy internal_error preserves existing fail-closed reconnect and same-ID replay", async () => {
  const f = fixture(), id = crypto.randomUUID();
  try {
    await f.start();
    f.client.sendTerminalNotification(id, "completed");
    await until(() => f.publications().length === 1);
    f.send({ type: "error", requestId: f.publications()[0]!.requestId, code: "internal_error", message: "Unread notification capacity reached." });
    await until(() => f.client.getStatus().state === "disconnected");
    expect(f.client.getTerminalNotificationRejection(id)).toBeUndefined();
    f.clock.fire(250);
    await until(() => f.publications().length === 2);
    expect(f.publications()[1]!.notificationId).toBe(id);
    f.send({ type: "notification_accepted", requestId: f.publications()[1]!.requestId, notificationId: id });
    await f.client.listSessions();
  } finally { await f.dispose(); }
});

test("native completion exposes capacity and explicitly retries the retained original ID", async () => {
  const f = fixture();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): unknown }>();
  const notices: string[] = [], diagnostics: unknown[] = [];
  const environment = {
    OMP_SESSION_AUTO_COLLAB: "0", OMP_SESSION_BUS_ENDPOINT: f.url,
    OMP_SESSION_BUS_MACHINE_KEY: "owned-capacity-test-machine-key-0001",
    OMP_SESSION_BUS_PC_ID: "owned", OMP_SESSION_BUS_ROLE: "participant",
    OMP_SESSION_BUS_NAME: "Owned capacity", OMP_SESSION_BUS_DASHBOARD_URL: undefined,
  };
  const prior = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  // The harness implements only native callbacks exercised by this source fixture.
  const pi = {
    arktype: arkType,
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? []; list.push(handler); handlers.set(event, list);
    },
    registerCommand(name: string, command: { handler(args: string, ctx: ExtensionContext): unknown }) { commands.set(name, command); },
    registerTool() {},
    logger: { info(...value: unknown[]) { diagnostics.push(value); }, warn(...value: unknown[]) { diagnostics.push(value); }, debug(...value: unknown[]) { diagnostics.push(value); } },
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: "tui", hasUI: true, cwd: "/owned", isIdle: () => true, agent: { kind: "main" },
    sessionManager: { getSessionId: () => "capacity-test", getSessionName: () => "Owned capacity", getHeader: () => ({ titleSource: "user" }), getEntries: () => [], getBranch: () => [], getSessionFile: () => undefined },
    ui: { notify(message: string) { notices.push(message); } },
    setTimeout: (callback: () => void, delay: number) => f.clock.setTimeout(callback, delay),
    setInterval: (callback: () => void, delay: number) => f.clock.setInterval(callback, delay),
    clearTimer: (timer: number) => f.clock.clearTimer(timer),
  } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  };
  try {
    sessionBusExtension(pi);
    const command = commands.get("session-bus")!;
    await emit("session_start", {});
    await until(async () => { await command.handler("", ctx); return notices.at(-1)!.includes("Session bus: registered"); });
    await emit("agent_start", {});
    await emit("turn_start", { turnIndex: 0 });
    await emit("session_stop", { session_id: "capacity-test", turn_id: 0, signal: new AbortController().signal, last_assistant_message: { stopReason: "stop" } });
    await emit("agent_end", { willContinue: false });
    await until(() => f.publications().length === 1);
    const original = f.publications()[0]!;
    f.send({ type: "error", requestId: original.requestId, code: NOTIFICATION_CAPACITY_ERROR_CODE, message: "Unread notification capacity reached." });
    await until(() => notices.some(message => message.startsWith("Terminal notification not stored")));
    await command.handler("", ctx);
    expect(notices.at(-1)).toContain(original.notificationId);
    expect(notices.at(-1)).toContain("no automatic retry");
    const stale = { ...ctx, sessionManager: { ...ctx.sessionManager } } as ExtensionContext;
    await command.handler(`retry-notification ${original.notificationId}`, stale);
    expect(notices.at(-1)).toContain("No retry submitted");
    await command.handler(`retry-notification ${crypto.randomUUID()}`, ctx);
    expect(notices.at(-1)).toContain("No retry submitted");
    await command.handler(`retry-notification ${original.notificationId}`, ctx);
    expect(notices.at(-1)).toContain("not an acknowledgement");
    await until(() => f.publications().length === 2);
    const retry = f.publications()[1]!;
    expect({ ...retry, requestId: original.requestId }).toEqual(original);
    // A second click while transmission is pending cannot replay an unknown outcome.
    await command.handler(`retry-notification ${original.notificationId}`, ctx);
    expect(notices.at(-1)).toContain("No retry submitted");
    f.send({ type: "notification_accepted", requestId: retry.requestId, notificationId: retry.notificationId });
    expect(JSON.stringify(diagnostics)).not.toContain(original.notificationId);
    expect(JSON.stringify(diagnostics)).not.toContain("owned-capacity-test-machine-key-0001");
    expect(f.publications().length).toBe(2);
    await emit("tool_approval_requested", { sessionId: "capacity-test", toolCallId: "owned-approval" });
    await until(() => f.publications().length === 3);
    const blocked = f.publications()[2]!;
    expect(blocked.kind).toBe("blocked");
    f.send({ type: "error", requestId: blocked.requestId, code: NOTIFICATION_CAPACITY_ERROR_CODE, message: "Unread notification capacity reached." });
    await until(async () => { await command.handler("", ctx); return notices.at(-1)!.includes(blocked.notificationId); });
    await emit("tool_approval_resolved", { sessionId: "capacity-test", toolCallId: "owned-approval" });
    await command.handler(`retry-notification ${blocked.notificationId}`, { ...ctx, mode: "rpc", hasUI: false } as ExtensionContext);
    expect(notices.at(-1)).toContain("No retry submitted");
    await command.handler(`retry-notification ${blocked.notificationId}`, ctx);
    await until(() => f.publications().length === 4);
    const blockedRetry = f.publications()[3]!;
    expect({ ...blockedRetry, requestId: blocked.requestId }).toEqual(blocked);
    f.send({ type: "notification_accepted", requestId: blockedRetry.requestId, notificationId: blockedRetry.notificationId });
    expect(JSON.stringify(diagnostics)).not.toContain(blocked.notificationId);
  } finally {
    await emit("session_shutdown", {});
    await f.dispose();
    for (const [key, value] of prior) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
