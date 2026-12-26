import { expect, test } from "bun:test";
import { type as arkType } from "@oh-my-pi/omptype";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ServerWebSocket } from "bun";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sessionBusExtension from "../src/extension/index";
import { clientFrameSchema, type ClientFrame } from "../src/shared/protocol";

/** Loads the real extension as the PC runtime launches it, sends one Manager instruction and returns the receipt. */
async function instruct(role: "session" | "sentinel" | "manager", terminal: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "instruction-target-")));
  const control = join(root, "control"), sessions = join(root, "sessions"), journal = join(sessions, "session.jsonl");
  mkdirSync(control); mkdirSync(sessions);
  writeFileSync(journal, JSON.stringify({ type: "session", id: "launched" }) + "\n");
  const shown: string[] = [];
  const registered = Promise.withResolvers<Extract<ClientFrame, { type: "register" }>>();
  const answered = Promise.withResolvers<Extract<ClientFrame, { type: "manager_instruction_receipt" }>>();
  let peer: ServerWebSocket<undefined> | undefined;
  const server = Bun.serve<undefined>({ hostname: "127.0.0.1", port: 0,
    fetch(request, server) { if (server.upgrade(request)) return; return new Response(null, { status: 400 }); },
    websocket: { open(socket) { peer = socket; }, message(socket, data) {
      const frame = clientFrameSchema.parse(JSON.parse(String(data)));
      if (frame.type === "manager_instruction_receipt") answered.resolve(frame);
      if (frame.type !== "register") return;
      socket.send(JSON.stringify({ type: "registered", sessionId: frame.session.sessionId, coordinator: false, managerInstructionVersion: 1 }));
      registered.resolve(frame);
    } },
  });
  const environment: Record<string, string | undefined> = {
    LOCALAPPDATA: root, XDG_CONFIG_HOME: root, PI_CONFIG_DIR: root, OMP_SESSION_AUTO_COLLAB: "0",
    OMP_SESSION_BUS_ENDPOINT: `ws://127.0.0.1:${server.port}/bus`, OMP_SESSION_BUS_MACHINE_KEY: "owned-instruction-target-machine-key-0001",
    OMP_SESSION_BUS_PC_ID: "owned", OMP_SESSION_BUS_ROLE: "participant", OMP_SESSION_BUS_NAME: "Launched", OMP_SESSION_BUS_DASHBOARD_URL: undefined,
    OMP_PC_RUNTIME_MANAGED_AGENT: role, OMP_PC_RUNTIME_LAUNCH_ID: crypto.randomUUID(), OMP_PC_RUNTIME_CONTROL_DIRECTORY: control,
    OMP_PC_RUNTIME_SESSION_DIRECTORY: terminal ? undefined : sessions, OMP_PC_RUNTIME_PROJECT_TERMINAL: terminal ? "1" : undefined,
    OMP_PC_RUNTIME_MANAGER_ID: role === "manager" ? crypto.randomUUID() : undefined,
  };
  const prior = Object.keys(environment).map(key => [key, process.env[key]] as const);
  const apply = (values: Iterable<readonly [string, string | undefined]>) => {
    for (const [key, value] of values) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  };
  const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
  const emit = async (name: string, event: unknown) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
  const pi = { arktype: arkType, registerCommand() {}, registerTool() {}, appendEntry() {},
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
    // The native host shows an admitted message and then reports it to the extension.
    sendMessage(message: { customType: string; content: string }) {
      shown.push(message.content);
      queueMicrotask(() => void emit("message_end", { message: { role: "custom", ...message } }));
    },
    logger: { info() {}, warn() {}, debug() {} },
  } as unknown as ExtensionAPI;
  const ctx = { mode: "tui", hasUI: true, cwd: root, isIdle: () => true, hasPendingMessages: () => false, agent: { kind: "main" },
    sessionManager: { getSessionId: () => "launched", getSessionName: () => "Launched", getHeader: () => ({ titleSource: "user" }),
      getEntries: () => [], getBranch: () => [], getSessionFile: () => journal, ensureOnDisk: async () => {} },
    // Only retries, deadlines and catch-up use timers; none is due here.
    ui: { notify() {} }, setTimeout: () => 0, setInterval: () => 0, clearTimer() {},
  } as unknown as ExtensionContext;
  try {
    apply(Object.entries(environment));
    sessionBusExtension(pi);
    await emit("session_start", {});
    const { session } = await registered.promise;
    const actionId = crypto.randomUUID();
    peer!.send(JSON.stringify({ type: "manager_instruction", actionId, text: "run the tests", expiresAt: Date.now() + 10_000,
      target: { pcId: session.pcId, sessionId: session.sessionId, instanceId: session.instanceId } }));
    const receipt = await answered.promise;
    expect(receipt.actionId).toBe(actionId);
    return { managedAgent: session.managedAgent, outcome: receipt.outcome, shown };
  } finally {
    await emit("session_shutdown", {});
    apply(prior);
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

test.each([["app session", false], ["project terminal", true]] as const)("a session launched by the PC runtime as %s takes a Manager instruction", async (_name, terminal) => {
  expect(await instruct("session", terminal)).toEqual({ managedAgent: undefined, outcome: { status: "delivered" },
    shown: ["From Manager, on your request\n\nrun the tests"] });
});

test.each(["sentinel", "manager"] as const)("a %s session never takes a Manager instruction", async role => {
  expect(await instruct(role, false)).toEqual({ managedAgent: role, outcome: { status: "refused", reason: "replaced" }, shown: [] });
});
