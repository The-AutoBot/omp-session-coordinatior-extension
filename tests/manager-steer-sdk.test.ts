import { expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { ManagerInstructionTarget, ManagerOwnerTurn, installSessionManager } from '../src/extension/session-manager';
import { SessionBusClient } from '../src/extension/session-bus-client';
import type { SessionDescriptor } from '../src/shared/protocol';

interface Fixture {
  root: string; base: string; challengeUrl: string; access: string; dashboardToken: string;
  host: { machineKey: string }; workerPc: { machineKey: string };
  managerSession: SessionDescriptor; workerTarget: SessionDescriptor; managerId: string; launchId: string;
  ownerA: { principal: string; ownerKey: string };
}
const fixture = process.env.MANAGER_STEER_FIXTURE;

async function observed(condition: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = performance.now() + 4500;
  while (!(await condition())) {
    if (performance.now() > deadline) throw Error(`Did not observe ${label}`);
    // The real loopback WebSocket and provider queue progress on Bun's event loop.
    await Bun.sleep(5);
  }
}

test.skipIf(!fixture)('native owner instruction and open question over a real two-PC broker', async () => {
  const config = JSON.parse(fixture!) as Fixture;
  const agentDir = join(config.root, 'agent');
  for (const key of Object.keys(process.env)) if (/^(?:OMP_|PI_|ANTHROPIC|OPENAI|GOOGLE|GEMINI|AZURE|AWS|GITHUB_TOKEN|GH_TOKEN)/.test(key)) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await mkdir(agentDir, { recursive: true });
  const request = globalThis.fetch;
  const fetchLocal = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== config.base && url.origin !== config.challengeUrl) throw Error('External network forbidden in native fixture');
    return request(input, init);
  };
  globalThis.fetch = Object.assign(fetchLocal, { preconnect: () => { throw Error('Preconnect forbidden'); } });
  // SDK imports initialize user paths. Load them only after the child is isolated.
  const sdk = await import('@oh-my-pi/pi-coding-agent');
  const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
  type ToolUIContext = NonNullable<Parameters<typeof initializeExtensions>[1]['uiContext']>;
  const { createMockModel } = await import('@oh-my-pi/pi-ai/providers/mock');
  const ws = new URL('/bus', config.base);
  ws.protocol = 'ws:';
  const timers = { setTimeout, clearTimer: clearTimeout };
  const form = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<{ data: { storage: string } }>();
  const formDialog: ToolUIContext['formDialog'] = async (_html, options) => {
    form.resolve();
    options?.signal?.addEventListener('abort', () => { dismissed = true; answer.resolve({ data: { storage: 'abort' } }); });
    return answer.promise;
  };
  let dismissed = false, shouldAsk = false, askAnswered = false;
  const uiContext = { formDialog, setWidget() {} } as unknown as ToolUIContext;
  const errors: string[] = [];
  const results: string[] = [];
  const manager = config.managerSession, worker = config.workerTarget;
  const command = 'Tell native worker to run my focused checks.';
  const expected = 'From Manager, on your request\n\nrun my focused checks.';
  let source!: ManagerOwnerTurn, target!: ManagerInstructionTarget;
  const sourceClient = new SessionBusClient({ url: ws.href, machineKey: config.host.machineKey, session: manager,
    allowSteer: false, interactiveRoot: true, timers, managementIdentity: { managerId: config.managerId, launchId: config.launchId },
    onInboundMessage: () => {}, onManagerInstruction: () => { throw Error('Manager is not an instruction target'); },
    onManagerPrompt: frame => source.prompt(frame),
  });
  const workerClient = new SessionBusClient({ url: ws.href, machineKey: config.workerPc.machineKey, session: worker,
    allowSteer: false, interactiveRoot: true, timers, onInboundMessage: () => {}, onManagerInstruction: frame => target.receive(frame),
  });
  const workerContexts: string[] = [];
  const modelSession = async (descriptor: SessionDescriptor, isManager: boolean) => {
    const mock = createMockModel({ handler: context => {
      if (isManager) {
        if (context.messages.at(-1)?.role === 'toolResult') return { content: ['Receipt read.'] };
        return { content: [{ type: 'toolCall', name: 'manager_instruction', arguments: {} }] };
      }
      workerContexts.push(JSON.stringify(context.messages));
      if (shouldAsk) {
        shouldAsk = false;
        return { content: [{ type: 'toolCall', name: 'ask', arguments: { html: '<form><fieldset><legend>Choose storage</legend><label><input type="radio" name="storage" value="a"> A</label><label><input type="radio" name="storage" value="b"> B</label></fieldset></form>' } }] };
      }
      return { content: ['Worker observed the prompt.'] };
    } });
    const model = { ...mock.model, provider: descriptor.pcId, api: descriptor.pcId, baseUrl: 'http://127.0.0.1:1' };
    const journal = sdk.SessionManager.inMemory(config.root, undefined, { sessionId: descriptor.sessionId });
    if (isManager) journal.appendCustomMessageEntry('manager:owner-prompt', command, true, { inputId: crypto.randomUUID() }, 'user');
    const created = await sdk.createAgentSession({ cwd: config.root, agentDir, model, settings: sdk.Settings.isolated(),
      sessionManager: journal, getApiKey: async () => 'owned-no-secret', bindProcessState: false, disableExtensionDiscovery: true,
      skills: [], rules: [], contextFiles: [], noContextFiles: true, promptTemplates: [], slashCommands: [], mcpTools: [], enableLsp: false,
      hasUI: true, toolNames: isManager ? [] : ['ask'], extensions: [(pi: ExtensionAPI) => {
        pi.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, apiKey: 'owned-no-secret', models: [model], streamSimple: mock.stream });
        if (isManager) {
          source = new ManagerOwnerTurn(pi, (op, signal) => sourceClient.managerRequest(op, signal));
          installSessionManager(pi, () => true, (op, signal) => sourceClient.managerRequest(op, signal), () => source);
          pi.on('message_start', event => source.message(event.message));
          pi.on('agent_end', () => source.end());
          pi.on('input', event => event.source === 'interactive' && source.terminal(event.text, !!event.images?.length) ? { handled: true } : undefined);
        } else {
          target = new ManagerInstructionTarget(pi, descriptor, () => workerClient.getStatus().state === 'registered',
            (actionId, outcome) => workerClient.managerInstructionReceipt({ type: 'manager_instruction_receipt', actionId, outcome }));
          pi.on('tool_call', event => { if (event.toolName === 'ask') target.openAsk(event.toolCallId); });
          pi.on('tool_result', event => { if (event.toolName === 'ask') { askAnswered = !event.isError; target.closeAsk(event.toolCallId); } });
          pi.on('message_end', event => target.displayed(event.message));
        }
      }],
    });
    // The two SDK sessions share this test process, not a global provider registry.
    created.session.agent.streamFn = mock.stream;
    if (!isManager) created.setToolUIContext(uiContext, true);
    await initializeExtensions(created.session, { mode: 'tui', ...(!isManager ? { uiContext } : {}),
      reportSendError: () => { errors.push('native send error'); }, reportRuntimeError: error => { errors.push(`${error.event}: ${error.error}`); } });
    if (isManager) created.session.subscribe(event => {
      if (event.type === 'tool_execution_end' && event.toolName === 'manager_instruction') {
        const first = event.result?.content?.[0];
        results.push(first?.type === 'text' ? first.text : 'Missing tool result');
      }
    });
    return created.session;
  };
  const receiver = await modelSession(worker, false);
  const sender = await modelSession(manager, true);
  const delivered = () => receiver.sessionManager.getEntries().filter(entry => entry.type === 'custom_message' && entry.customType === 'manager:requested-instruction');
  const receipts = () => sender.sessionManager.getEntries().filter(entry => entry.type === 'custom_message' && entry.customType === 'manager:receipt');
  const submit = async (text: string) => {
    const response = await fetch(`${config.base}/internal/manager`, {
      method: 'POST', headers: { Authorization: `Bearer ${config.dashboardToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...config.ownerA, operation: { kind: 'owner_prompt', operationId: crypto.randomUUID(), target: { pcId: manager.pcId, sessionId: manager.sessionId, instanceId: manager.instanceId }, text, expiresAt: Date.now() + 30000 } }),
    });
    expect(response.status).toBe(200);
  };
  try {
    workerClient.start(); sourceClient.start();
    await observed(() => !!sourceClient.managementConnectionId() && workerClient.getStatus().state === 'registered', 'two native sessions registered');
    const connectionId = sourceClient.managementConnectionId()!;
    const challenge = await fetch(`${config.challengeUrl}/?connection=${connectionId}`, { headers: { Authorization: `Bearer ${config.access}` } });
    const proof = await challenge.json() as { challengeId: string; connectionId: string; nonce: string };
    expect(sourceClient.managerProof({ type: 'manager_bind_proof', challengeId: proof.challengeId, connectionId: proof.connectionId, nonce: proof.nonce })).toBe(true);
    await observed(async () => (await sourceClient.managerRequest({ kind: 'status' })).ok, 'exact Manager proof');

    await sender.prompt('Read the historic owner request');
    for (const customType of ['manager:summary', 'session_notification', 'sentinel:correction', 'collab-prompt']) {
      await sender.promptCustomMessage({ customType, content: command, display: true, attribution: customType === 'collab-prompt' ? 'user' : 'agent' });
    }
    await sender.sendUserMessage(command);
    expect(results).toHaveLength(6);
    expect(results.every(text => text.includes('Only a new, authenticated owner message'))).toBe(true);
    expect(delivered()).toHaveLength(0);

    await submit(command);
    await observed(() => results.length === 7, 'Manager called the instruction tool');
    expect(results[6]).toContain('Delivered');
    await observed(() => delivered().length === 1, 'native worker journal row');
    expect(delivered()).toEqual([expect.objectContaining({ content: expected, attribution: 'agent', display: true })]);
    await observed(() => workerContexts.some(context => context.includes('run my focused checks.')), 'instruction in worker model context');
    await observed(() => receipts().length === 1, 'Manager journal receipt');
    expect(receipts()[0]).toMatchObject({ content: expect.stringContaining('Delivered') });

    shouldAsk = true;
    const running = receiver.prompt('Open a real blocking ask');
    await form.promise;
    await submit('Tell native worker to run after the open question.');
    await observed(() => receipts().length === 2, 'waiting receipt');
    expect(receipts()[1]).toMatchObject({ content: expect.stringContaining('Its question is still open') });
    expect(delivered()).toHaveLength(1);
    expect(dismissed).toBe(false);
    answer.resolve({ data: { storage: 'b' } });
    await running;
    await observed(() => delivered().length === 2 && askAnswered, 'owner answered, then native instruction arrived');
    expect(delivered()[1]).toMatchObject({ attribution: 'agent', content: expect.stringContaining('run after the open question.') });
    expect(receipts()).toHaveLength(2);

    const result = await sender.extensionRunner!.emitInput('Tell native worker to handle the terminal request.', undefined, 'interactive');
    expect(result?.handled).toBe(true);
    await observed(() => delivered().length === 3 && receipts().length === 3, 'native terminal owner input');
    expect(delivered()[2]).toMatchObject({ attribution: 'agent', content: expect.stringContaining('handle the terminal request.') });
    expect(errors).toEqual([]);
    console.log('Native owner instruction and wait observed');
  } finally {
    answer.resolve({ data: { storage: 'b' } });
    sourceClient.shutdown(); workerClient.shutdown();
    await sender.dispose(); await receiver.dispose();
    globalThis.fetch = request;
  }
}, 16000);
