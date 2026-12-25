import assert from "node:assert/strict";
import { join } from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ReportPublishResult } from "../src/shared/reports";

type Fixture = { root: string; bus: string; pcId: string; machineKey: string; title: string; body: string };
const input = await new Response(Bun.stdin.stream()).json() as Fixture;
assert.match(input.bus, /^ws:\/\/127\.0\.0\.1:\d+\/bus$/);
for (const name of Object.keys(process.env)) {
  if (/^(?:OMP_|PI_|ANTHROPIC|OPENAI|GOOGLE|GEMINI|AZURE|AWS|GITHUB_TOKEN|GH_TOKEN)/.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  HOME: input.root, USERPROFILE: input.root, APPDATA: input.root, LOCALAPPDATA: input.root,
  PI_CODING_AGENT_DIR: join(input.root, "agent"), OMP_SESSION_AUTO_COLLAB: "0",
  OMP_SESSION_BUS_ENDPOINT: input.bus, OMP_SESSION_BUS_PC_ID: input.pcId,
  OMP_SESSION_BUS_MACHINE_KEY: input.machineKey, OMP_SESSION_BUS_ROLE: "participant",
  OMP_SESSION_BUS_NAME: "Local SDK agent",
});
const unexpectedNetwork = () => { throw new Error("Unexpected HTTP or provider use in the SDK fixture"); };
globalThis.fetch = Object.assign(unexpectedNetwork, { preconnect: unexpectedNetwork }) as typeof fetch;
// Load the SDK only after setting an owned home and disabling provider network calls.
const sdk = await import("@oh-my-pi/pi-coding-agent");
const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
const { default: extension } = await import("../src/extension/index");
const model: Model<"owned-reports-fixture"> = {
  id: "owned", name: "Owned test model", provider: "owned-reports-fixture", api: "owned-reports-fixture",
  compat: undefined, identity: { class: "unknown" }, baseUrl: "http://127.0.0.1:1", reasoning: false,
  input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 32,
};
const manager = sdk.SessionManager.inMemory(input.root);
const { session } = await sdk.createAgentSession({
  cwd: input.root, agentDir: join(input.root, "agent"), settings: sdk.Settings.isolated(), sessionManager: manager,
  model, getApiKey: async () => "synthetic-no-secret", disableExtensionDiscovery: true, skills: [], rules: [], contextFiles: [],
  promptTemplates: [], slashCommands: [], enableMCP: false, enableLsp: false, toolNames: [], extensions: [extension],
});
try {
  await initializeExtensions(session, { mode: "rpc", reportSendError: unexpectedNetwork, reportRuntimeError: unexpectedNetwork });
  const runner = session.extensionRunner;
  assert.ok(runner);
  const tool = runner.getRegisteredTool("publish_report")?.definition;
  const bus = runner.getRegisteredTool("session_bus")?.definition;
  assert.ok(tool && bus);
  const deadline = Date.now() + 4000;
  for (;;) {
    const { details } = await bus.execute("report-fixture-status", { action: "status" }, undefined, undefined, runner.createContext());
    if (details && typeof details === "object" && "state" in details && details.state === "registered") break;
    assert.ok(Date.now() < deadline, "Session bus registration deadline");
    await Bun.sleep(10);
  }
  const run = (params: Record<string, unknown>, signal?: AbortSignal) => tool.execute(crypto.randomUUID(), params, signal, undefined, runner.createContext());
  const { title, body } = input;
  const args = { title, body, tags: ["gardening"], scheduleRunId: "gardening-fixture" };
  const published = (await run(args)).details as ReportPublishResult;
  assert.equal(published.status, "saved");
  assert.equal(published.duplicate, false);
  const { id, pcId } = published.report;
  assert.equal(pcId, input.pcId);
  const duplicate = (await run({ ...args, reportId: id })).details;
  assert.deepEqual(duplicate, { status: "saved", report: { id, pcId }, duplicate: true });
  const conflict = (await run({ ...args, reportId: id, body: "Other report content" })).details;
  assert.deepEqual(conflict, { status: "refused", reason: "id_conflict" });
  const oversized = (await run({ ...args, body: "é".repeat(32 * 1024 + 1) })).details;
  assert.deepEqual(oversized, { status: "refused", reason: "too_large" });
  const cancelled = (await run(args, AbortSignal.abort())).details as { status: string };
  assert.equal(cancelled.status, "not_sent");
  console.log(`REPORTS_TOOL_PROOF=${JSON.stringify({ pcId, id, sessionId: manager.getSessionId() })}`);
} finally {
  await session.dispose();
}
