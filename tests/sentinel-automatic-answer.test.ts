import { expect, test } from 'bun:test';
import { AskTool } from '@oh-my-pi/pi-coding-agent/tools/ask';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import type { ExtensionAPI, ToolResultEvent } from '@oh-my-pi/pi-coding-agent';
import { SentinelCorrection } from '../src/extension/sentinel-correction';

test('the attribution hook rewrites only an exact prepared native ask result with matching submitted values', async () => {
  const host = new SentinelCorrection({} as ExtensionAPI, () => true, 'worker', crypto.randomUUID(), () => {});
  const signal = new AbortController().signal;
  const values = {format: 'short'};
  const operation = {kind: 'prepare_automatic_answer' as const, toolCallId: 'ask-1', values, expiresAt: Date.now() + 30_000};
  expect(host.prepareAnswer(operation, signal)).toEqual({kind: 'error', code: 'unavailable'});
  host.openAsk(operation.toolCallId);
  expect(host.prepareAnswer(operation, signal)).toEqual({kind: operation.kind, sessionId: 'worker'});
  const ask = new AskTool({hasUI: false, settings: Settings.isolated(), getPlanModeState: () => ({enabled: true})} as never);
  const html = '<form><label>Which format?<select name="format"><option value="short" selected>Brief</option><option value="long">Detailed</option></select></label></form>';
  const result = await ask.execute(operation.toolCallId, {html} as never, signal, undefined, {hasUI: true, abort() {}, ui: {
    formDialog: async () => ({data: values}),
  }} as never);
  const event = {...result, type: 'tool_result' as const, toolName: 'ask', toolCallId: operation.toolCallId, input: {html}, isError: false} as ToolResultEvent;
  expect(result.content[0]).toMatchObject({text: 'User answers:\n{\n  "format": "short"\n}'});
  expect(host.markAnswer({...event, toolCallId: 'different'})).toBeUndefined();
  const marked = host.markAnswer(event);
  expect(marked?.content?.[0]).toMatchObject({text: 'Sentinel automatic answer attempted. The submitted values match; this is not owner approval.\n{\n  "format": "short"\n}'});
  expect(marked?.details).toMatchObject({sentinelAutomatic: true});
  expect(host.markAnswer(event)).toBeUndefined();
  host.openAsk(operation.toolCallId);
  host.prepareAnswer(operation, signal);
  expect(host.markAnswer({...event, content: [{type: 'text', text: 'User answers:\n{"format":"long"}'}]})).toBeUndefined();
});
