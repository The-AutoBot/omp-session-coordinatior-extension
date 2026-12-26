import { test, expect } from 'bun:test';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { fitWindow, installSessionManager, ManagerInstructionSender, ManagerSummaryTimer, MANAGER_REVIEW_MS } from '../src/extension/session-manager';
import { managerOperationSchema, type ManagerOperation, type ManagerResult } from '../src/shared/manager';

type ListedSession = { target: { pcId: string; sessionId: string; instanceId: string }; name: string; online: boolean; observedAt: number };
function fixture(options: { entries?: unknown[]; changes?: boolean; changesOnlyThrough?: number; partial?: boolean; unknown?: boolean; notifications?: boolean; listUnavailable?: boolean; inboxUnavailable?: boolean; notificationAt?: number; replies?: (string | Error)[]; sessions?: ListedSession[]; entryChars?: (sessionId: string) => number; onList?: (calls: number) => void } = {}) {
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
    if (operation.kind === 'list') {
      if (options.listUnavailable) return { ok: false, code: 'runtime_unavailable' };
      const items = options.sessions ?? [{ target, name: 'Worker', online: true, observedAt: now }], start = Number(operation.cursor ?? 0), page = items.slice(start, start + 100), total = items.length;
      options.onList?.(operations.filter(item => item.kind === 'list').length);
      return { ok: true, value: { kind: 'list', page: { items: page, total, nextCursor: start + 100 < total ? String(start + 100) : null } } } as ManagerResult;
    }
    if (operation.kind === 'changes' && options.sessions) {
      const session = options.sessions.find(item => item.target.instanceId === operation.target.instanceId)!;
      if (!session.online) return { ok: false, code: 'stale_target' };
      const entries = Array.from({ length: 10 }, (_, index) => ({ at: operation.from + index, text: `CHANGED_${session.target.sessionId}_${index} ` + 'x'.repeat(options.entryChars?.(session.target.sessionId) ?? 0) }));
      return { ok: true, value: { kind: 'changes', target: operation.target, result: { kind: 'changes', sessionId: session.target.sessionId, from: operation.from, to: operation.to, entries, nextCursor: null, truncated: false, coverage: { from: operation.from, to: operation.to, complete: true, gaps: [] } } } };
    }
    if (operation.kind === 'changes') {
      const changed = options.changes && operation.to <= (options.changesOnlyThrough ?? Infinity);
      return { ok: true, value: { kind: 'changes', target, result: { kind: 'changes', sessionId: target.sessionId, from: operation.from, to: operation.to, entries: options.entries ?? (changed ? [{ at: operation.from, text: `IN_WINDOW_${operation.to}` }] : []), nextCursor: null, truncated: !!options.partial, coverage: { from: operation.from, to: operation.to, complete: !options.partial, gaps: options.partial ? ['Some entries omitted'] : [] } } } } as ManagerResult;
    }
    throw Error('unexpected_operation');
  };
  wake = new ManagerSummaryTimer(pi, ctx, managerId, instanceId, () => current, request, () => now);
  return { wake, sent, records, operations, contexts, get calls() { return calls; }, get now() { return now; }, set busy(value: boolean) { busy = value; }, set pending(value: boolean) { pending = value; }, set current(value: boolean) { current = value; },
    hold() { release = () => {}; }, release() { release?.(); release = undefined; },
    async flush() { for (let i = 0; i < 64; i++) await Promise.resolve(); },
    async tick() { now += MANAGER_REVIEW_MS; const [id, callback] = timers.entries().next().value!; timers.delete(id); callback(); for (let i = 0; i < 64; i++) await Promise.resolve(); },
    advance(ms: number) { now += ms; },
  };
}

function summaryData(context: unknown[]) {
  const [prompt] = context as [{ content: [{ text: string }] }];
  return JSON.parse(prompt.content[0].text.split('\n').at(-1)!) as { changes: Array<{ name: string; entries: unknown[] }>; closed: string[]; unchecked: string[] };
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
  try { await f.wake.reconcile(); await f.tick(); expect(f.calls).toBe(1); expect(f.contexts[0]).toHaveLength(1); const text = JSON.stringify(f.contexts[0]); expect(text).toContain('IN_WINDOW'); expect(text).toContain('partial'); expect(text).not.toContain('OLD_ROOT_MARKER'); expect(text).not.toContain('OLD_WAKE'); expect(f.sent).toHaveLength(1); expect(f.sent[0]!.options.triggerTurn).toBe(false); expect(JSON.stringify(f.sent[0])).toContain('Not fully read: '); } finally { f.wake.close(); }
});

test('busy defers latest frozen tick only, never slides window to idle or queues backlog', async () => {
  const f = fixture({ changes: true });
  try { await f.wake.reconcile(); f.busy = true; await f.tick(); await f.tick(); const end = f.now; f.advance(5 * 60000); f.busy = false; f.wake.idle(); await f.flush(); const queries = f.operations.filter(o => o.kind === 'changes'); expect(queries).toHaveLength(1); expect(queries[0]).toMatchObject({ from: end - MANAGER_REVIEW_MS, to: end }); expect(JSON.stringify(f.contexts)).toContain('an earlier window, because this chat was busy'); expect(f.calls).toBe(1); } finally { f.wake.close(); }
});

test('exclusive end boundary rejected and incomplete no-change coverage does not call provider', async () => {
  const f = fixture({ entries: [{ at: MANAGER_REVIEW_MS * 3, text: 'AFTER_TICK' }] });
  try { await f.wake.reconcile(); await f.tick(); expect(f.calls).toBe(0); expect(f.sent[0]!.message.content).toBe('Last 30 minutes: no changes seen. Could not check Worker.'); } finally { f.wake.close(); }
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
  try { await f.wake.reconcile(); await f.tick(); expect(f.calls).toBe(0); expect(f.sent[0]!.message.content).toBe('Last 30 minutes: no changes seen. Could not check older notifications, Worker.'); } finally { f.wake.close(); }
});

test('notification-only offline summary deduplicates alerts and names what was not checked, without acknowledgement', async () => {
  const f = fixture({ notifications: true, listUnavailable: true, partial: true });
  try {
    await f.wake.reconcile(); f.busy = true; await f.tick(); const end = f.now; f.advance(60000); f.busy = false; f.wake.idle(); await f.flush();
    expect(f.calls).toBe(1); expect(f.sent).toHaveLength(1);
    expect(f.operations.filter(o => o.kind === 'notifications')).toEqual([{ kind: 'notifications', from: end - MANAGER_REVIEW_MS, to: end, limit: 100 }]);
    const text = JSON.stringify(f.contexts);
    expect(text.match(/ALERT_MARKER/g)).toHaveLength(1);
    for (const marker of ['Offline Worker', 'the session list', 'older notifications', 'not proof of task completion', 'receipt time']) expect(text).toContain(marker);
    expect(f.operations.every(o => ['status', 'notifications', 'list'].includes(o.kind))).toBe(true);
    expect(f.sent[0]!.options.triggerTurn).toBe(false);
  } finally { f.wake.close(); }
});

test('unavailable inbox and exclusive-end receipts disclose gaps without provider calls', async () => {
  for (const options of [{ inboxUnavailable: true }, { notifications: true, notificationAt: MANAGER_REVIEW_MS * 3 }]) {
    const f = fixture(options);
    try { await f.wake.reconcile(); await f.tick(); expect(f.calls).toBe(0); expect(f.sent[0]!.message.content).toBe('Last 30 minutes: no changes seen. Could not check notifications.'); } finally { f.wake.close(); }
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

test('a window reads the live sessions behind 120 closed ones and leaves the closed ones out', async () => {
  const session = (sessionId: string, online: boolean, observedAt: number): ListedSession =>
    ({ target: { pcId: 'owned', sessionId, instanceId: crypto.randomUUID() }, name: sessionId, online, observedAt });
  const start = MANAGER_REVIEW_MS * 2;
  const closed = Array.from({ length: 120 }, (_, index) => session(`old-${index}`, false, start - 1));
  const f = fixture({ sessions: [...closed, session('live-a', false, start + 1), session('live-a', true, start), session('live-b', true, start), session('just-closed', false, start + 1)] });
  try {
    await f.wake.reconcile(); await f.tick();
    expect(f.operations.flatMap(o => o.kind === 'changes' ? [o.target.sessionId] : [])).toEqual(['live-a', 'live-b']);
    const data = summaryData(f.contexts[0]!);
    expect(data.changes.map(change => [change.name, change.entries.length])).toEqual([['live-a', 10], ['live-b', 10]]);
    expect(data.closed).toEqual(['just-closed']);
    expect(data.unchecked).toEqual([]);
  } finally { f.wake.close(); }
});

test('only old closed sessions give one short sentence', async () => {
  const f = fixture({ sessions: Array.from({ length: 120 }, (_, index) => ({ target: { pcId: 'owned', sessionId: `old-${index}`, instanceId: crypto.randomUUID() }, name: `old-${index}`, online: false, observedAt: 1 })) });
  try {
    await f.wake.reconcile(); await f.tick();
    expect(f.calls).toBe(0);
    expect(f.sent.map(item => item.message.content)).toEqual(['Last 30 minutes: no session changes or notifications.']);
  } finally { f.wake.close(); }
});

test('one busy session loses its oldest rows and does not crowd out the quiet ones', async () => {
  const live = ['busy', 'quiet-a', 'quiet-b'].map(sessionId => ({ target: { pcId: 'owned', sessionId, instanceId: crypto.randomUUID() }, name: sessionId, online: true, observedAt: 0 }));
  const f = fixture({ sessions: live, entryChars: sessionId => sessionId === 'busy' ? 7900 : 0 });
  try {
    await f.wake.reconcile(); await f.tick();
    const text = JSON.stringify(f.contexts);
    for (const marker of ['CHANGED_quiet-a_0', 'CHANGED_quiet-b_0', 'CHANGED_busy_9', 'partial']) expect(text).toContain(marker);
    expect(text).not.toContain('CHANGED_busy_0');
  } finally { f.wake.close(); }
});

function sender(answer: (operation: ManagerOperation, signal?: AbortSignal) => Promise<ManagerResult>) {
  const rows: Array<{ type: string; content: string; inContext: boolean }> = [], operations: ManagerOperation[] = [], timers: Array<() => void> = [];
  let busy = false;
  const pi = { sendMessage(message: { customType: string; content: string; excludeFromContext?: boolean }, options: { triggerTurn?: boolean }) {
    expect(options.triggerTurn).toBe(false);
    rows.push({ type: message.customType, content: message.content, inContext: !message.excludeFromContext });
  } } as unknown as ExtensionAPI;
  const ctx = { isIdle: () => !busy, setTimeout(callback: () => void) { timers.push(callback); return timers.length; }, clearTimer() {} } as unknown as ExtensionContext;
  const source = new ManagerInstructionSender(pi, ctx, (operation, signal) => { operations.push(operation); return answer(operation, signal); });
  return { source, rows, operations, timers, set busy(value: boolean) { busy = value; }, async flush() { for (let i = 0; i < 32; i++) await Promise.resolve(); } };
}
const instructed = (value: Omit<Extract<Extract<ManagerResult, { ok: true }>['value'], { kind: 'instruct' }>, 'kind'>): ManagerResult => ({ ok: true, value: { kind: 'instruct', ...value } });

test('an owner message is delivered once without a model turn and keeps its receipt in context', async () => {
  const f = sender(async () => instructed({ outcome: { status: 'delivered' } }));
  const inputId = crypto.randomUUID();
  f.source.receive({ inputId, text: 'Tell worker to run', expiresAt: Date.now() + 1000 });
  await f.flush();
  expect(f.operations).toEqual([{ kind: 'instruct', inputId }]);
  expect(f.rows).toEqual([
    { type: 'manager:owner-prompt', content: 'Tell worker to run', inContext: true },
    { type: 'manager:receipt', content: 'Delivered to the session. This does not mean the work is complete.', inContext: true },
  ]);
});

test('several matches show the candidates to choose from', async () => {
  const f = sender(async () => instructed({ outcome: { status: 'refused', reason: 'ambiguous' }, candidates: [
    { pc: 'GAK-Laptop', pcId: 'pc-1', name: 'First', sessionId: 'one', online: true }, { pc: 'GAK-Laptop', pcId: 'pc-1', name: 'Second', sessionId: 'two', online: true }] }));
  f.source.receive({ inputId: crypto.randomUUID(), text: 'Tell the session on GAK-Laptop to run', expiresAt: Date.now() + 1000 });
  await f.flush();
  expect(f.rows[1]!.content).toContain('Refused. More than one session matches.');
  expect(f.rows[1]!.content).toContain('GAK-Laptop: First (online). Use “Tell one on pc-1 to …”');
  expect(f.rows[1]!.content).toContain('GAK-Laptop: Second (online). Use “Tell two on pc-1 to …”');
});

test('an expired or replayed owner frame changes nothing: a newer request goes on and no row is added', async () => {
  const pending = Promise.withResolvers<ManagerResult>();
  const old = { inputId: crypto.randomUUID(), text: 'Tell worker to do one', expiresAt: Date.now() + 1000 };
  const f = sender(async operation => operation.kind === 'instruct' && operation.inputId === old.inputId ? instructed({ outcome: { status: 'delivered' } }) : pending.promise);
  f.source.receive(old);
  await f.flush();
  f.source.receive({ inputId: crypto.randomUUID(), text: 'Tell worker to do two', expiresAt: Date.now() + 1000 });
  await f.flush();
  f.source.receive(old);
  f.source.receive({ inputId: crypto.randomUUID(), text: 'Tell worker to do three', expiresAt: Date.now() });
  await f.flush();
  pending.resolve(instructed({ outcome: { status: 'delivered' } }));
  await f.flush();
  expect(f.operations).toHaveLength(2);
  const receipt = 'Delivered to the session. This does not mean the work is complete.';
  expect(f.rows.map(row => row.content)).toEqual(['Tell worker to do one', receipt, 'Tell worker to do two', receipt]);
});

test('an owner request that expires at the coordinator is shown as refused', async () => {
  const f = sender(async () => instructed({ outcome: { status: 'refused', reason: 'expired' } }));
  f.source.receive({ inputId: crypto.randomUUID(), text: 'Tell worker to run', expiresAt: Date.now() + 1000 });
  await f.flush();
  expect(f.rows.map(row => row.content)).toEqual(['Tell worker to run', 'Refused. The owner request expired before delivery.']);
});

test('the whole window stays within its size, and what is left out is marked', () => {
  const entries = (count: number, text: string) => Array.from({ length: count }, (_, at) => ({ at, text: `${at} ${text}` }));
  const size = (window: unknown) => Buffer.byteLength(JSON.stringify(window));
  const notifications = Array.from({ length: 100 }, (_, index) => ({ notificationId: String(index), body: '\u20ac'.repeat(900) })) as never[];
  const base = { from: 0, to: 1, closed: Array.from({ length: 300 }, (_, index) => `closed-${index}`), notifications, unchecked: [] };
  for (const text of ['x'.repeat(7000), '\u20ac'.repeat(7000), '\u0001'.repeat(7000)]) {
    const window = fitWindow({ ...base, changes: Array.from({ length: 32 }, (_, index) => ({ name: `busy-${index}`, entries: entries(20, text) })) });
    expect(size(window)).toBeLessThanOrEqual(64000);
    expect(window.changes).toHaveLength(32);
    expect(window.changes.every(session => session.partial && session.entries.at(-1)!.text.startsWith('19 '))).toBe(true);
    expect(window.unchecked).toEqual(['older notifications']);
    expect(window.closed.at(-1)).toBe('280 more');
  }
  const quiet = { ...base, notifications: [], closed: [], changes: [{ name: 'quiet', entries: entries(3, 'done') }] };
  expect(fitWindow(quiet)).toEqual(quiet);
});

test('a session that resumes while the list is read is still found', async () => {
  const session = (sessionId: string, online: boolean): ListedSession => ({ target: { pcId: 'owned', sessionId, instanceId: crypto.randomUUID() }, name: sessionId, online, observedAt: 0 });
  const sessions = Array.from({ length: 120 }, (_, index) => session(`old-${index}`, false));
  const f = fixture({ sessions, onList: calls => { if (calls === 1) sessions.unshift(session('resumed', true)); } });
  try {
    await f.wake.reconcile(); await f.tick();
    expect(f.operations.flatMap(o => o.kind === 'changes' ? [o.target.sessionId] : [])).toEqual(['resumed']);
  } finally { f.wake.close(); }
});

test('a second owner message ends an undelivered first one, and each receipt follows its message', async () => {
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const f = sender((operation, signal) => {
    if (operation.kind !== 'instruct') throw Error('unexpected operation');
    if (operation.inputId === second) return Promise.resolve(instructed({ outcome: { status: 'delivered' } }));
    const { promise, resolve } = Promise.withResolvers<ManagerResult>();
    signal!.addEventListener('abort', () => resolve({ ok: false, code: 'outcome_unknown' }));
    return promise;
  });
  f.source.receive({ inputId: first, text: 'Tell worker to do one', expiresAt: Date.now() + 1000 });
  await f.flush();
  f.source.receive({ inputId: second, text: 'Tell worker to do two', expiresAt: Date.now() + 1000 });
  await f.flush();
  expect(f.operations).toEqual([{ kind: 'instruct', inputId: first }, { kind: 'instruct', inputId: second }]);
  expect(f.rows.map(row => row.content)).toEqual([
    'Tell worker to do one', 'Delivery unknown. Check the target chat before sending again.',
    'Tell worker to do two', 'Delivered to the session. This does not mean the work is complete.',
  ]);
});

test('terminal input is authorized first, and other input cancels it before delivery', async () => {
  const authorization = Promise.withResolvers<ManagerResult>();
  const f = sender(async operation => operation.kind === 'owner_input' && operation.text ? authorization.promise : { ok: true, value: { kind: 'owner_input' } });
  expect(f.source.terminal('Tell worker to run', false)).toBe(true);
  expect(f.source.terminal('What changed?', false)).toBe(false);
  authorization.resolve({ ok: true, value: { kind: 'owner_input' } });
  await f.flush();
  expect(f.operations.map(operation => operation.kind)).toEqual(['owner_input', 'owner_input']);
  expect(f.rows[1]!.content).toContain('A newer input or cancellation ended the owner request before delivery.');
});

test('delivery does not wait for a busy chat, but its rows do', async () => {
  const f = sender(async () => instructed({ outcome: { status: 'waiting' } }));
  f.busy = true;
  f.source.receive({ inputId: crypto.randomUUID(), text: 'Tell worker to run', expiresAt: Date.now() + 1000 });
  await f.flush();
  expect(f.operations).toHaveLength(1);
  expect(f.rows).toEqual([]);
  f.busy = false;
  f.timers.at(-1)!();
  expect(f.rows.map(row => row.type)).toEqual(['manager:owner-prompt', 'manager:receipt']);
});
