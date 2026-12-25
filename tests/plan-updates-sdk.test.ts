import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { installPlanUpdates } from "../src/extension/plan-updates";

test("OMP journals an idle todo edit and replicates a scripted edit in its settled result", async () => {
  const root = process.env.PROGRESS_SDK_FIXTURE;
  if (!root) {
    const home = await mkdtemp(join(tmpdir(), "progress-native-"));
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|pathext)$/i.test(key)));
    const child = Bun.spawn([process.execPath, "--no-env-file", "test", import.meta.path], { cwd: home,
      env: { ...inherited, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home,
        PI_CONFIG_DIR: home, PI_CODING_AGENT_DIR: join(home, "agent"), PROGRESS_SDK_FIXTURE: home }, stdout: "pipe", stderr: "pipe" });
    try {
      const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, output + errors).toBe(0);
      expect(output).toContain("PROGRESS_NATIVE_PROOF");
    } finally {
      if (child.exitCode === null) { child.kill(); await child.exited; }
      await rm(home, { recursive: true, force: true });
    }
    return;
  }

  const forbidden = () => { throw new Error("No model or network calls allowed"); };
  globalThis.fetch = Object.assign(forbidden, { preconnect: forbidden });
  // SDK imports must follow the owned home and provider fence in the child.
  const sdk = await import("@oh-my-pi/pi-coding-agent");
  const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
  const { getLatestTodoPhasesFromEntries } = await import("@oh-my-pi/pi-coding-agent/tools/todo");
  const { TodoCommandController } = await import("@oh-my-pi/pi-coding-agent/modes/controllers/todo-command-controller");
  const manager = sdk.SessionManager.inMemory(root);
  const model: Model<"progress-fixture"> = { id: "owned", name: "Owned", provider: "progress-fixture", api: "progress-fixture",
    baseUrl: "http://127.0.0.1:1", compat: undefined, identity: { class: "unknown" }, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 32 };
  const { session } = await sdk.createAgentSession({ cwd: root, agentDir: join(root, "agent"), sessionManager: manager,
    settings: sdk.Settings.isolated(), model, getApiKey: async () => "owned-no-secret", bindProcessState: false,
    disableExtensionDiscovery: true, skills: [], rules: [], contextFiles: [], noContextFiles: true, promptTemplates: [],
    slashCommands: [], mcpTools: [], enableLsp: false, toolNames: ["todo", "eval"],
    extensions: [pi => {
      installPlanUpdates(pi, () => true);
      pi.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, apiKey: "owned-no-secret",
        models: [{ id: model.id, name: model.name, api: model.api, reasoning: model.reasoning, input: model.input,
          cost: model.cost, contextWindow: 32000, maxTokens: 32 }], streamSimple: forbidden });
    }] });
  const requestId = manager.appendMessage({ role: "user", content: "Keep this request unchanged.\nBuild and inspect.", timestamp: Date.now() });
  try {
    await initializeExtensions(session, { reportSendError: forbidden, reportRuntimeError: forbidden });
    const todo = session.getToolByName("todo")!, evaluator = session.getToolByName("eval")!;
    for (const args of [{ op: "init", items: ["Build login"] }, { op: "done", task: "Build login" }] as const) {
      const result = await todo.execute(args.op, args.op === "init" ? { ...args, items: [...args.items] } : args);
      expect(result.isError).toBeFalsy();
      manager.appendMessage({ role: "toolResult", toolCallId: args.op, toolName: "todo", timestamp: Date.now(), ...result, isError: false });
    }
    const evalResult = await evaluator.execute("eval-work", { language: "js", timeout: 5, code:
      'await tool.todo({ op: "append", phase: "Tasks", items: ["Inspect login"] }); print("Script completed");' });
    expect(evalResult.isError, JSON.stringify(evalResult.content)).toBeFalsy();
    const scriptEntry = manager.getLeafEntry();
    expect(scriptEntry?.type === "custom" && scriptEntry.customType).toBe("user_todo_edit");
    const browserWithoutExtension = manager.getBranch().filter(entry => entry.type !== "custom");
    const tasks = (entries: SessionEntry[]) => getLatestTodoPhasesFromEntries(entries).flatMap(phase => phase.tasks);
    expect(tasks(browserWithoutExtension).map(task => task.content)).toEqual(["Build login"]);
    expect(tasks(manager.getBranch())).toEqual([{ content: "Build login", status: "completed" }, { content: "Inspect login", status: "in_progress" }]);

    expect(evalResult.content).toEqual([{ type: "text", text: "Script completed" }]);
    expect(evalResult.details).toMatchObject({ autobotPlanUpdates: [{ id: scriptEntry?.id, requestId,
      phases: [{ name: "Tasks", tasks: [{ content: "Build login", status: "completed" }, { content: "Inspect login", status: "in_progress" }] }] }] });
    manager.appendMessage({ role: "toolResult", toolName: "eval", toolCallId: "eval-work", timestamp: Date.now(),
      content: evalResult.content, details: evalResult.details, isError: false });

    const observed = Promise.withResolvers<void>();
    manager.onEntryAppended = entry => {
      if (entry.type !== "custom_message" || entry.customType !== "autobot:plan-update") return;
      try {
        expect(entry.excludeFromContext).toBe(true);
        expect(entry.details).toMatchObject([{ requestId, phases: [] }]);
        observed.resolve();
      } catch (error) { observed.reject(error); }
    };
    let status = "";
    // Only display callbacks are supplied by the fixture; the command and its journal are native SDK.
    const todoCommand = new TodoCommandController({
      session, agent: session.agent, sessionManager: manager, setTodos: () => {},
      showStatus: (text: string) => { status = text; },
    } as unknown as InteractiveModeContext);
    await todoCommand.handleTodoCommand("rm");
    expect(status).toBe("Cleared all todos.");
    await observed.promise;
    expect(session.getTodoPhases()).toEqual([]);
    expect(manager.snapshotForReplication().entries.filter(entry => entry.type === "custom_message" && entry.customType === "autobot:plan-update")).toHaveLength(1);
    console.log("PROGRESS_NATIVE_PROOF");
  } finally { await session.dispose(); }
}, 12000);
