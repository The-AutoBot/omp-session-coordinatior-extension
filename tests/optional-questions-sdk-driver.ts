import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionUIContext, SessionManager } from "@oh-my-pi/pi-coding-agent";
import type { Model } from "@oh-my-pi/pi-ai";
import { optionalQuestionActionResultSchema, optionalQuestionPageSchema, type OptionalQuestionAction } from "../src/shared/optional-questions";

type Fixture = { root: string; bus: string; origin: string; pcId: string; machineKey: string; owner: string };
const input = await new Response(Bun.stdin.stream()).json() as Fixture;
assert.match(input.bus, /^ws:\/\/127\.0\.0\.1:\d+\/bus$/);
assert.match(input.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
for (const name of Object.keys(process.env)) {
  if (/^(?:OMP_|PI_|ANTHROPIC|OPENAI|GOOGLE|GEMINI|AZURE|AWS|GITHUB_TOKEN|GH_TOKEN)/.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  HOME: input.root, USERPROFILE: input.root, APPDATA: input.root, LOCALAPPDATA: input.root,
  PI_CODING_AGENT_DIR: join(input.root, "agent"), OMP_SESSION_AUTO_COLLAB: "0",
  OMP_SESSION_BUS_ENDPOINT: input.bus, OMP_SESSION_BUS_PC_ID: input.pcId,
  OMP_SESSION_BUS_MACHINE_KEY: input.machineKey, OMP_SESSION_BUS_ROLE: "participant",
  OMP_SESSION_BUS_NAME: "Optional SDK agent",
});
const originalFetch = globalThis.fetch;
const forbidden = () => { throw new Error("Unexpected network or native extension error"); };
globalThis.fetch = Object.assign((request: Request | URL | string, init?: RequestInit) => {
  const url = new URL(request instanceof Request ? request.url : request);
  if (url.origin !== input.origin || url.pathname !== "/api/optional-questions") return forbidden();
  return originalFetch(request, init);
}, { preconnect: forbidden }) as typeof fetch;
// The native SDK captures its profile paths at module load, after the fixture owns HOME.
const sdk = await import("@oh-my-pi/pi-coding-agent");
const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
const mockPath = pathToFileURL(join(import.meta.dir, "../node_modules/@oh-my-pi/pi-ai/src/providers/mock.ts")).href;
const { createMockModel } = await import(mockPath);
const { default: extension } = await import("../src/extension/index");
const first = crypto.randomUUID(), late = crypto.randomUUID(), unanswered = crypto.randomUUID(), forbiddenApproval = crypto.randomUUID();
const inFlightAnswer = "Use cache", receiptAnswer = "Continue with the receipts page";
const formOpened = Promise.withResolvers<void>(), releaseForm = Promise.withResolvers<void>();
let cancelled = false, completedWork = false;
const failures: string[] = [];
const uiContext = new Proxy({
  formDialog: async (_form: string, options: { signal?: AbortSignal }) => {
    const abort = () => { cancelled = true; releaseForm.resolve(); };
    options.signal?.addEventListener("abort", abort, { once: true });
    formOpened.resolve();
    try { await releaseForm.promise; return cancelled ? undefined : { data: { blocking: "confirmed-by-human" } }; }
    finally { options.signal?.removeEventListener("abort", abort); }
  },
  notify() {}, timeoutStartsOnPresentation: false,
}, { get: (target, key) => key in target ? Reflect.get(target, key) : key === "then" ? undefined : () => undefined }) as unknown as ExtensionUIContext;

const pageUrl = `${input.origin}/api/optional-questions?pcId=${encodeURIComponent(input.pcId)}`;
const headers = { Authorization: `Bearer ${input.owner}`, Origin: input.origin, "Content-Type": "application/json" };
const page = async () => optionalQuestionPageSchema.parse(await (await fetch(pageUrl, { headers, signal: AbortSignal.timeout(2000) })).json());
const act = async (action: OptionalQuestionAction) => optionalQuestionActionResultSchema.parse(await (await fetch(pageUrl, {
  method: "POST", headers, body: JSON.stringify(action), signal: AbortSignal.timeout(2000),
})).json());
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  const end = performance.now() + 5000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    assert.ok(performance.now() < end, "Expected native or portal completion was not observed");
    await Bun.sleep(10);
  }
}

const mockCalls: string[] = [];
const manager = sdk.SessionManager.create(input.root, join(input.root, "sessions"));
const post = (id: string, question: string, options?: string[]) => ({ type: "toolCall", name: "ask_later", arguments: {
  id, question, ...(options ? { options } : {}), recommendation: "Keep local", meanwhile: "Continue the fixture work.",
} });
const report = { type: "toolCall", name: "optional_work_fixture", arguments: {} };
const html = '<form><fieldset><legend>Unrelated blocking question</legend><label><input type="radio" name="blocking" value="confirmed-by-human" checked>Confirm</label><label><input type="radio" name="blocking" value="other">Other</label></fieldset></form>';
const original = await open(manager, (messages, n) => {
  if (n === 0) return { content: [post(first, "Where to store results?", ["Keep local", inFlightAnswer])] };
  if (n === 1) return { content: [post(late, "Where to go next?")] };
  if (n === 2) return { content: [
    post(unanswered, "Optional question with no answer"),
    { type: "toolCall", name: "ask_later", arguments: { id: forbiddenApproval, question: "Deploy now?",
      recommendation: "Do not deploy", meanwhile: "Do nothing", requiresApproval: true } },
    report,
  ] };
  if (n === 3) {
    assert.ok(messages.includes("Use the normal blocking question for approvals."));
    return { content: [{ type: "toolCall", name: "ask", arguments: { html } }] };
  }
  assert.ok(messages.includes(`Owner's answer: \\\"${inFlightAnswer}\\\"`));
  assert.ok(messages.includes("confirmed-by-human"));
  return { content: ["WORK_USED_CACHE"] };
});
const journal = manager.getSessionFile();
assert.ok(journal);
try {
  await original.registered();
  const run = original.session.prompt("Work and ask two optional questions; then ask an unrelated blocking question.");
  await Promise.race([formOpened.promise, run.then(() => { throw new Error("Native blocking form did not open"); })]);
  try {
    assert.equal(completedWork, true);
    const questions = (await page()).questions;
    assert.equal(questions.find(item => item.id === first)?.status, "open");
    assert.equal(questions.find(item => item.id === late)?.status, "open");
    assert.equal(questions.find(item => item.id === unanswered)?.status, "open");
    assert.equal(questions.some(item => item.id === forbiddenApproval), false);
    await until(page, value => value.questions.find(item => item.id === first)?.target === "working");
    assert.equal((await act({ action: "answer", id: first, answer: inFlightAnswer })).question.status, "waiting");
    assert.equal((await act({ action: "answer", id: first, answer: "Keep local" })).updated, false);
    assert.equal(cancelled, false);
    assert.equal(mockCalls.length, 4);
  } finally { releaseForm.resolve(); }
  await run;
  assert.equal(cancelled, false);
  assert.match(JSON.stringify(original.session.messages.at(-1)), /WORK_USED_CACHE/);
  await until(page, value => value.questions.find(item => item.id === first)?.status === "sent");
  await until(page, value => value.questions.find(item => item.id === late)?.target === "idle");
  assert.equal((await act({ action: "answer", id: late, answer: receiptAnswer })).question.status, "late");
  assert.equal(mockCalls.length, 5);
  assert.equal(manager.getEntries().filter(entry => entry.type === "custom_message" && entry.details === first).length, 1);
} finally { releaseForm.resolve(); await original.session.dispose(); }

const resumedManager = await sdk.SessionManager.open(journal, join(input.root, "sessions"));
const resumed = await open(resumedManager, messages => {
  assert.ok(messages.includes(receiptAnswer));
  return { content: ["WORK_USED_LATE_REPLY"] };
});
try {
  await resumed.registered();
  const reopened = await until(page, value => value.questions.find(item => item.id === late)?.target === "idle");
  assert.equal(reopened.questions.find(item => item.id === unanswered)?.status, "open");
  assert.equal(mockCalls.length, 5);
  assert.equal((await act({ action: "send", id: late })).updated, true);
  assert.equal((await act({ action: "send", id: late })).updated, false);
  await until(page, value => value.questions.find(item => item.id === late)?.status === "sent");
  await until(async () => JSON.stringify(resumed.session.messages.at(-1)), value => value.includes("WORK_USED_LATE_REPLY"));
  assert.equal(mockCalls.length, 6);
  assert.equal(resumedManager.getEntries().filter(entry => entry.type === "custom_message" && entry.details === late).length, 1);
  assert.deepEqual(failures, []);
  console.log("Native 19.8.14: work continued without answers; explicit approval was refused; the blocking form survived and the provider used the inbox reply once. An unanswered question and a late reply survived journal reopen. Explicit Send caused one turn.");
} finally { await resumed.session.dispose(); }

async function open(sessionManager: SessionManager, handler: (messages: string, n: number) => { content: unknown[] }) {
  let n = 0;
  const mock = createMockModel({ handler: (context: { messages: unknown[] }) => {
    const messages = JSON.stringify(context.messages);
    mockCalls.push(messages);
    return handler(messages, n++);
  } });
  const model: Model<"optional-fixture"> = { ...mock.model, provider: "optional-fixture", api: "optional-fixture",
    baseUrl: "http://127.0.0.1:1", contextWindow: 200000, maxTokens: 4096 };
  const sessionResult = await sdk.createAgentSession({
    cwd: input.root, agentDir: join(input.root, "agent"), settings: sdk.Settings.isolated(), sessionManager,
    model, getApiKey: async () => "synthetic-no-secret", bindProcessState: false, disableExtensionDiscovery: true,
    skills: [], rules: [], contextFiles: [], noContextFiles: true, promptTemplates: [], slashCommands: [],
    enableMCP: false, enableLsp: false, hasUI: true, toolNames: ["ask"], extensions: [extension, pi => {
      pi.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, apiKey: "synthetic-no-secret",
        models: [{ ...model, contextWindow: 200000, maxTokens: 4096, cost: model.cost, input: model.input }], streamSimple: mock.stream });
      pi.registerTool({ name: "optional_work_fixture", label: "Fixture work", description: "Record visible fixture progress.", parameters: pi.arktype({}),
        async execute() { completedWork = true; return { content: [{ type: "text", text: "WORK_CONTINUED_WITH_RECOMMENDATION" }], details: null }; } });
    }],
  });
  const { session } = sessionResult;
  sessionResult.setToolUIContext(uiContext, true);
  await initializeExtensions(session, { mode: "tui", uiContext,
    reportSendError: () => { failures.push("send error"); }, reportRuntimeError: () => { failures.push("runtime error"); } });
  const runner = session.extensionRunner;
  assert.ok(runner);
  const bus = runner.getRegisteredTool("session_bus")?.definition;
  assert.ok(bus);
  return { session, async registered() {
    await until(async () => (await bus.execute(crypto.randomUUID(), { action: "status" }, undefined, undefined, runner.createContext())).details,
      details => !!details && typeof details === "object" && "state" in details && details.state === "registered");
  } };
}
