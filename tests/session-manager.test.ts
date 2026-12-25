import { test, expect } from 'bun:test';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { installSessionManager, ManagerSummaryTimer, MANAGER_REVIEW_MS } from '../src/extension/session-manager';
import { managerOperationSchema, type ManagerOperation, type ManagerResult } from '../src/shared/manager';

function fixture(options: { entries?: unknown[]; changes?: boolean; changesOnlyThrough?: number; partial?: boolean; unknown?: boolean; notifications?: boolean; listUnavailable?: boolean; inboxUnavailable?: boolean; notificationAt?: number; replies?: (string | Error)[] } = {}) {
  const managerId = crypto.randomUUID(), instanceId = crypto.randomUUID();
  const target = { pcId: 'owned', sessionId: 'worker', instanceId: crypto.randomUUID() };
  let now = MANAGER_REVIEW_MS * 2, busy = false, pending = false, current = true;
  const timers = new Map<number, () => void>(), sent: Array<{ message: { content: string; display: boolean }; options: { triggerTurn: boolean } }> = [], records: Array<{ phase: string }> = [], operations: ManagerOperation[] = [], contexts: unknown[][] = [];
  let next = 0, calls = 0, release: (() => void) | undefined;
  const pi = { appendEntry(_type: string, data: { phase: string }) { records.push(data); }, sendMessage(message: { content: string; display: boolean }, options: { triggerTurn: boolean }) { sent.push({ message, options }); if (options.triggerTurn) throw Error('unexpected_root_turn'); } } as unknown as ExtensionAPI;
  let wake: ManagerSummaryTimer;
  const ctx = { sessionManager: { getEntries: () => options.unknown ? [{ type: 'custom', customType: 'manager:summary-state', data: { managerId, id: 'unknown', at: now, from: now - MANAGER_REVIEW_MS, to: now, phase: 'intent' } }] : [], getSessionId: () => 'manager' },
    isIdle: () => !busy, hasPendingMessages: () => pending,
    setTimeout(fn: () => void) { const id = ++next; timers.set(id, fn); return id; }, clearTimer(id: number) { timers.delete(id); },
    async runEphemeralTurn(args: Parameters<NonNullable<ExtensionContext['runEphemeralTurn']>>[0]) {
      calls++;
      expect(args.tools).toBe(false);
      const prompt = { role: 'user', content: [{ type: 'text', text: args.promptText }] };
      contexts.push(wake.filter([{ role: 'user', content: 'OLD_ROOT_MARKER' }, { customType: 'manager:update', content: 'OLD_WAKE' }, prompt]));
      if (release) { const gate = Promise.withResolvers<void>(); release = gate.resolve; await gate.promise; }
      const reply = options.replies?.[calls - 1];
      if (reply instanceof Error) throw reply;
      return { replyText: reply ?? 'Worker: changed a file. Coverage limited where indicated.' };
    },
  } as unknown as ExtensionContext;
  const request = async (operation: ManagerOperation): Promise<ManagerResult> => {
    operations.push(operation);
    if (operation.kind === 'status') return { ok: true, value: { kind: 'status', snapshot: { manager: { id: managerId, hostPcId: 'owned', lifecycle: 'online', binding: { managerId, hostPcId: 'owned', launchId: crypto.randomUUID(), sessionId: 'manager', instanceId, generation: 1 } }, observedAt: now } } };
    if (operation.kind === 'notifications') {
      if (options.inboxUnavailable) return { ok: false, code: 'storage_unavailable' };
      const item = { notificationId: crypto.randomUUID(), pcId: 'owned', sessionId: 'offline-worker', sessionLabel: 'Offline Worker', sessionName: 'Offline Worker', sessionRole: 'participant', createdAt: new Date(options.notificationAt ?? operation.from).toISOString(), kind: 'blocked', title: 'ALERT_MARKER', body: 'Needs review', readAt: new Date(operation.from).toISOString(), turnNumber: null, durationMs: null, outcome: null, inputType: null };
      return { ok: true, value: { kind: 'notifications', page: { items: options.notifications ? [item, item] : [], nextCursor: options.partial ? 'opaque-more' : null }, coverage: { from: operation.from, to: operation.to, complete: !options.partial, gaps: options.partial ? ['Retention may omit older receipts'] : [] } } } as ManagerResult;
    }
    if (operation.kind === 'list') return options.listUnavailable ? { ok: false, code: 'runtime_unavailable' } : { ok: true, value: { kind: 'list', page: { items: [{ target, name: 'Worker', managedAgent: undefined }], total: 1, nextCursor: null } } } as ManagerResult;
    if (operation.kind === 'changes') {
      const changed = options.changes && operation.to <= (options.changesOnlyThrough ?? Infinity);
      return { ok: true, value: { kind: 'changes', target, result: { kind: 'changes', sessionId: target.sessionId, from: operation.from, to: operation.to, entries: options.entries ?? (changed ? [{ at: operation.from, text: `IN_WINDOW_${operation.to}` }] : []), nextCursor: null, truncated: !!options.partial, coverage: { from: operation.from, to: operation.to, complete: !options.partial, gaps: options.partial ? ['Some entries omitted'] : [] } } } } as ManagerResult;
    }
    throw Error('unexpected_operation');
  };
  wake = new ManagerSummaryTimer(pi, ctx, managerId, instanceId, () => current, request, () => now);
  return { wake, sent, records, operations, contexts, get calls() { return calls; }, get now() { return now; }, set busy(value: boolean) { busy = value; }, set pending(value: boolean) { pending = value; }, set current(value: boolean) { current = value; },
    hold() { release = () => {}; }, release() { release?.(); release = undefined; },
    async flush() { for (let i = 0; i < 16; i++) await Promise.resolve(); },
    async tick() { now += MANAGER_REVIEW_MS; const [id, callback] = timers.entries().next().value!; timers.delete(id); callback(); for (let i = 0; i < 16; i++) await Promise.resolve(); },
    advance(ms: number) { now += ms; },
  };
}

test('normal workers cannot register Manager tools; removed coordination operations reject', () => {
  let count = 0;
  installSessionManager({ registerTool() { count++; } } as unknown as ExtensionAPI, () => false, async () => ({ ok: false, code: 'not_authorized' }));
  expect(count).toBe(0);
  for (const kind of ['action', 'events', 'events_ack', 'propose_assignment', 'task_update', 'questions']) expect(managerOperationSchema.safeParse({ kind }).success).toBe(false);
});

test('first tick only after full interval; no changes posts visible notice without model or trigger', async () => {
  const f = fixture();
  try { await f.wake.reconcile(); await f.wake.reconcile(); f.wake.idle(); await f.flush(); expect(f.sent).toEqual([]); expect(f.operations.map(o => o.kind)).toEqual(['status', 'status']); await f.tick(); expect(f.sent).toHaveLength(1); expect(f.calls).toBe(0); expect(f.sent[0]!.options.triggerTurn).toBe(false); expect(f.sent[0]!.message.display).toBe(true); expect(f.records.map(r => r.phase)).toEqual(['intent', 'settled']); } finally { f.wake.close(); }
});

test('summary sees only frozen in-window delta; historical root/wake excluded and partial coverage explicit', async () => {
  const f = fixture({ changes: true, partial: true });
  try { await f.wake.reconcile(); await f.tick(); expect(f.calls).toBe(1); expect(f.contexts[0]).toHaveLength(1); const text = JSON.stringify(f.contexts[0]); expect(text).toContain('IN_WINDOW'); expect(text).toContain('Some entries omitted'); expect(text).not.toContain('OLD_ROOT_MARKER'); expect(text).not.toContain('OLD_WAKE'); expect(f.sent).toHaveLength(1); expect(f.sent[0]!.options.triggerTurn).toBe(false); } finally { f.wake.close(); }
});

test('busy defers latest frozen tick only, never slides window to idle or queues backlog', async () => {
  const f = fixture({ changes: true });
  try { await f.wake.reconcile(); f.busy = true; await f.tick(); await f.tick(); const end = f.now; f.advance(5 * 60000); f.busy = false; f.wake.idle(); await f.flush(); const queries = f.operations.filter(o => o.kind === 'changes'); expect(queries).toHaveLength(1); expect(queries[0]).toMatchObject({ from: end - MANAGER_REVIEW_MS, to: end }); expect(JSON.stringify(f.contexts)).toContain('Older busy windows'); expect(f.calls).toBe(1); } finally { f.wake.close(); }
});

test('exclusive end boundary rejected and incomplete no-change coverage does not call provider', async () => {
  const f = fixture({ entries: [{ at: MANAGER_REVIEW_MS * 3, text: 'AFTER_TICK' }] });
  try { await f.wake.reconcile(); await f.tick(); expect(f.calls).toBe(0); expect(f.sent[0]!.message.content).toContain('invalid window'); } finally { f.wake.close(); }
});

test('unknown prior window is never replayed but later half-hour windows continue', async () => {
  const f = fixture({ unknown: true, changes: true });
  try {
    const oldEnd = f.now;
    await f.wake.reconcile(true); await f.flush();
    expect(f.calls).toBe(0); expect(f.sent).toEqual([]);
    await f.tick(); expect(f.calls).toBe(1);
    f.wake.disconnected(); await f.wake.reconcile(true); await f.flush();
    expect(f.calls).toBe(1);
    await f.tick(); expect(f.calls).toBe(2);
    expect(f.operations.filter(o => o.kind === 'changes').map(o => ({ from: o.from, to: o.to }))).toEqual([
      { from: oldEnd, to: oldEnd + MANAGER_REVIEW_MS },
      { from: oldEnd + MANAGER_REVIEW_MS, to: oldEnd + MANAGER_REVIEW_MS * 2 },
    ]);
  } finally { f.wake.close(); }
});

test('single active summary fences interrupted output without disabling later due windows', async () => {
  const f = fixture({ changes: true });
  try {
    f.hold(); await f.wake.reconcile(); await f.tick(); expect(f.calls).toBe(1);
    await f.tick(); expect(f.calls).toBe(1);
    await f.wake.reconcile(true); f.release(); await f.flush(); expect(f.sent).toEqual([]);
    f.wake.idle(); await f.flush(); expect(f.calls).toBe(2); expect(f.sent).toHaveLength(1);
    const windows = f.operations.filter(o => o.kind === 'changes').map(o => ({ from: o.from, to: o.to }));
    expect(windows).toEqual([
      { from: MANAGER_REVIEW_MS * 2, to: MANAGER_REVIEW_MS * 3 },
      { from: MANAGER_REVIEW_MS * 3, to: MANAGER_REVIEW_MS * 4 },
    ]);
  } finally { f.wake.close(); }
});

test('a twice-failed window is not retried a third time; the new window still gets one retry', async () => {
  const f = fixture({ changes: true, replies: [Error('offline'), '  ', 'Recovered.'] });
  try {
    await f.wake.reconcile();
    await f.tick();
    expect(f.sent[0]!.message.content).toContain('the summary model request failed');
    await f.tick();
    expect(f.sent[1]!.message.content).toContain('the summary model returned no text');
    expect(f.sent[1]!.message.content).toContain('The previous window could not be recovered.');
    await f.tick();
    const first = `IN_WINDOW_${3 * MANAGER_REVIEW_MS}`, second = `IN_WINDOW_${4 * MANAGER_REVIEW_MS}`;
    expect(JSON.stringify(f.contexts[1])).toContain(first);
    const final = JSON.stringify(f.contexts[2]);
    expect(final).toContain(second);
    expect(final).not.toContain(first);
    expect(f.calls).toBe(3);
    expect(f.sent[2]!.message.content).toBe('Recovered.');
  } finally { f.wake.close(); }
});

test('an in-flight failure retries when the next tick is already due, even without fresh changes', async () => {
  const lastChange = MANAGER_REVIEW_MS * 3;
  const f = fixture({ changes: true, changesOnlyThrough: lastChange, replies: [Error('offline'), 'Recovered.'] });
  try {
    f.hold();
    await f.wake.reconcile();
    await f.tick();
    await f.tick();
    expect(f.calls).toBe(1);
    expect(f.sent).toEqual([]);
    f.release();
    await f.flush();
    expect(f.calls).toBe(2);
    expect(f.sent.map(item => item.message.content)).toEqual(['Manager update failed: the summary model request failed.', 'Recovered.']);
    expect(JSON.stringify(f.contexts[1])).toContain(`IN_WINDOW_${lastChange}`);
  } finally { f.wake.close(); }
});

test('a retry expires if its next window is skipped or the Manager disconnects', async () => {
  for (const reconnect of [false, true]) {
    const f = fixture({ changes: true, replies: [Error('offline')] });
    try {
      await f.wake.reconcile();
      await f.tick();
      const failedChange = `IN_WINDOW_${f.now}`;
      if (reconnect) {
        f.wake.disconnected();
        await f.wake.reconcile();
        f.wake.idle();
        await f.flush();
      } else {
        f.busy = true;
        await f.tick();
        f.busy = false;
      }
      expect(f.calls).toBe(1);
      await f.tick();
      expect(f.calls).toBe(2);
      expect(JSON.stringify(f.contexts[1])).not.toContain(failedChange);
      expect(f.sent).toHaveLength(2);
    } finally { f.wake.close(); }
  }
});

test('an overlong answer posts a clipped summary rather than dropping the window', async () => {
  const f = fixture({ changes: true, replies: ['Worker: ' + 'x'.repeat(2400) + ' omit this tail'] });
  try {
    await f.wake.reconcile();
    await f.tick();
    const summary = f.sent[0]!.message.content;
    expect(summary.startsWith('Worker: ')).toBe(true);
    expect(summary.endsWith('…')).toBe(true);
    expect(summary.length).toBeLessThanOrEqual(2400);
    expect(summary).not.toContain('omit this tail');
  } finally { f.wake.close(); }
});

test('disconnect discards pending tick and new binding waits full interval; stale ownership emits nothing', async () => {
  const f = fixture();
  try { await f.wake.reconcile(); f.busy = true; await f.tick(); f.wake.disconnected(); f.busy = false; await f.wake.reconcile(); f.wake.idle(); await f.flush(); expect(f.sent).toEqual([]); f.current = false; await f.tick(); expect(f.sent).toEqual([]); } finally { f.wake.close(); }
});

test('empty partial window posts bounded unavailable notice without inference', async () => {
  const f = fixture({ partial: true });
  try { await f.wake.reconcile(); await f.tick(); expect(f.calls).toBe(0); expect(f.sent[0]!.message.content).toContain('no changes confirmed; coverage limited'); expect(f.sent[0]!.message.content.length).toBeLessThan(600); } finally { f.wake.close(); }
});

test('notification-only offline summary deduplicates alerts and discloses retention without acknowledgement', async () => {
  const f = fixture({ notifications: true, listUnavailable: true, partial: true });
  try {
    await f.wake.reconcile(); f.busy = true; await f.tick(); const end = f.now; f.advance(60000); f.busy = false; f.wake.idle(); await f.flush();
    expect(f.calls).toBe(1); expect(f.sent).toHaveLength(1);
    expect(f.operations.filter(o => o.kind === 'notifications')).toEqual([{ kind: 'notifications', from: end - MANAGER_REVIEW_MS, to: end, limit: 100 }]);
    const text = JSON.stringify(f.contexts);
    expect(text.match(/ALERT_MARKER/g)).toHaveLength(1);
    for (const marker of ['Offline Worker', 'Retention may omit', 'Session list unavailable', 'more retained alerts', 'not proof of task completion', 'receipt time']) expect(text).toContain(marker);
    expect(f.operations.every(o => ['status', 'notifications', 'list'].includes(o.kind))).toBe(true);
    expect(f.sent[0]!.options.triggerTurn).toBe(false);
  } finally { f.wake.close(); }
});

test('unavailable inbox and exclusive-end receipts disclose gaps without provider calls', async () => {
  for (const options of [{ inboxUnavailable: true }, { notifications: true, notificationAt: MANAGER_REVIEW_MS * 3 }]) {
    const f = fixture(options);
    try { await f.wake.reconcile(); await f.tick(); expect(f.calls).toBe(0); expect(f.sent[0]!.message.content).toContain('coverage limited'); expect(f.sent[0]!.message.content).toContain('Notification inbox'); } finally { f.wake.close(); }
  }
});

test('human read tool preserves historical notification window and opaque pagination without side effects', async () => {
  let tool: Parameters<ExtensionAPI['registerTool']>[0] | undefined;
  const operations: ManagerOperation[] = [];
  const result: ManagerResult = { ok: true, value: { kind: 'notifications', page: { items: [], nextCursor: 'next-opaque' }, coverage: { from: 0, to: MANAGER_REVIEW_MS * 4, complete: false, gaps: ['Retention limited'] } } };
  installSessionManager({ registerTool(value: Parameters<ExtensionAPI['registerTool']>[0]) { tool = value; } } as unknown as ExtensionAPI, () => true, async operation => { operations.push(operation); return result; });
  const operation: Extract<ManagerOperation, { kind: 'notifications' }> = { kind: 'notifications', from: 0, to: MANAGER_REVIEW_MS * 4, limit: 50, cursor: 'opaque-owner-bound' };
  const response = await tool!.execute('human', operation, new AbortController().signal, undefined, {} as ExtensionContext);
  expect(operations).toEqual([operation]);
  expect(response.details).toEqual(result);
  for (const invalid of [
    { ...operation, from: -1 }, { ...operation, from: Number.NaN }, { ...operation, to: Number.MAX_SAFE_INTEGER + 1 },
    { ...operation, to: Date.now() + 60000 }, { ...operation, from: operation.to + 1 },
    { ...operation, limit: 101 }, { ...operation, limit: 1.5 }, { ...operation, acknowledge: true },
  ]) expect(managerOperationSchema.safeParse(invalid).success).toBe(false);
});

test('session changes and notification signals share one bounded scheduled model call', async () => {
  const f = fixture({ changes: true, notifications: true });
  try {
    await f.wake.reconcile(); await f.tick();
    expect(f.calls).toBe(1); expect(f.sent).toHaveLength(1);
    const text = JSON.stringify(f.contexts);
    expect(text).toContain('IN_WINDOW'); expect(text).toContain('ALERT_MARKER');
    expect(text).toContain('5 short bullets'); expect(text).toContain('maximum 120 words');
    expect(f.contexts[0]).toHaveLength(1);
  } finally { f.wake.close(); }
});
