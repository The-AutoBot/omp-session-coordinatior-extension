import { expect, test } from 'bun:test';
import { AskTool } from '@oh-my-pi/pi-coding-agent/tools/ask';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import type { ExtensionAPI, ToolResultEvent } from '@oh-my-pi/pi-coding-agent';
import { SentinelCorrection } from '../src/extension/sentinel-correction';
import { inspectOperationSchema } from '../src/shared/session-consult';

test('the attribution hook rewrites only an exact prepared native ask result with matching submitted values', async () => {
  const host = new SentinelCorrection({} as ExtensionAPI, () => true, 'worker', crypto.randomUUID(), () => {});
  const signal = new AbortController().signal;
  const values = {format: 'short', notes: ''};
  const legacy = {kind: 'prepare_automatic_answer' as const, toolCallId: 'ask-1', values, expiresAt: Date.now() + 30_000};
  expect(inspectOperationSchema.safeParse(legacy).success).toBe(false);
  const operation = {...legacy, policy: 'routine-only-v1' as const};
  expect(host.prepareAnswer(operation, signal)).toEqual({kind: 'error', code: 'unavailable'});
  host.openAsk(operation.toolCallId);
  expect(host.prepareAnswer(operation, signal)).toEqual({kind: operation.kind, sessionId: 'worker'});
  const ask = new AskTool({hasUI: false, settings: Settings.isolated(), getPlanModeState: () => ({enabled: true})} as never);
  const html = '<form><label>Which format?<select name="format"><option value="short" selected>Brief</option><option value="long">Detailed</option></select></label><label>Optional notes<textarea name="notes"></textarea></label></form>';
  const result = await ask.execute(operation.toolCallId, {html} as never, signal, undefined, {hasUI: true, abort() {}, ui: {
    formDialog: async () => ({data: values}),
  }} as never);
  const event = {...result, type: 'tool_result' as const, toolName: 'ask', toolCallId: operation.toolCallId, input: {html}, isError: false} as ToolResultEvent;
  expect(result.content[0]).toMatchObject({text: 'User answers:\n{\n  "format": "short",\n  "notes": ""\n}'});
  expect(await host.markAnswer({...event, toolCallId: 'different'})).toBeUndefined();
  expect(await host.markAnswer(event)).toBeUndefined();

  host.openAsk(operation.toolCallId);
  host.prepareAnswer(operation, signal);
  expect(host.prepareAnswer({...operation, field: {name: 'format', stage: 'sent'}}, signal)).toMatchObject({kind: 'error'});
  expect(host.prepareAnswer({...operation, field: {name: 'format', stage: 'armed'}}, signal)).toMatchObject({kind: operation.kind});
  expect(host.prepareAnswer({...operation, field: {name: 'notes', stage: 'armed'}}, signal)).toMatchObject({kind: operation.kind});
  const final = host.markAnswer(event);
  expect(host.prepareAnswer({...operation, field: {name: 'format', stage: 'sent'}}, signal)).toMatchObject({kind: operation.kind});
  expect(host.prepareAnswer({...operation, field: {name: 'notes', stage: 'sent'}}, signal)).toMatchObject({kind: operation.kind});
  const marked = await final;
  expect(marked?.content?.[0]).toMatchObject({text: "Sentinel selected these fields automatically: format, notes. This is not the owner's approval. Ask the owner before deployment, release, deletion, reset, overwrite, data migration, spending, any credential or permission action, force-push or remote branch changes, production changes, sending anything to other people, installation, machine settings changes, or work outside the authorized scope.\n{\n  \"format\": \"short\",\n  \"notes\": \"\"\n}"});
  expect(marked?.details).toMatchObject({sentinelAutomatic: {policy: 'routine-only-v1', submitted: values, fields: ['format', 'notes']}});
  expect(await host.markAnswer(event)).toBeUndefined();

  host.openAsk(operation.toolCallId);
  host.prepareAnswer(operation, signal);
  host.prepareAnswer({...operation, field: {name: 'format', stage: 'armed'}}, signal);
  host.prepareAnswer({...operation, field: {name: 'format', stage: 'sent'}}, signal);
  const mixed = await host.markAnswer({...event, content: [{type: 'text', text: 'User answers:\n{"format":"short","notes":"An owner note"}'}]});
  expect(mixed?.details).toMatchObject({sentinelAutomatic: {fields: ['format'], submitted: {format: 'short', notes: 'An owner note'}}});
  expect(mixed?.content?.[0]).toMatchObject({text: expect.stringContaining('automatically: format. This is not the owner')});

  host.openAsk(operation.toolCallId);
  host.prepareAnswer(operation, signal);
  expect(host.prepareAnswer({...operation, expiresAt: Date.now() - 1, field: {name: 'format', stage: 'armed'}}, signal)).toMatchObject({kind: 'error'});
  expect(await host.markAnswer({...event, details: {timedOut: true}})).toBeUndefined();

  host.openAsk(operation.toolCallId);
  host.prepareAnswer(operation, signal);
  host.prepareAnswer({...operation, field: {name: 'format', stage: 'armed'}}, signal);
  const uncertain = await host.markAnswer(event);
  expect(uncertain?.details).toMatchObject({sentinelAutomatic: {fields: [], possible: ['format']}});
  expect(uncertain?.content?.[0]).toMatchObject({text: expect.stringContaining('Possibly automatic, not confirmed: format. This is not the owner')});
});
