import type { ExtensionAPI, ToolResultEvent, ToolResultEventResult } from '@oh-my-pi/pi-coding-agent';
import { routineAnswerPolicy, type SentinelCorrectionRequest, type SentinelCorrectionStatus } from '../shared/sentinel-correction';
import type { InspectOperation, InspectResult } from '../shared/session-consult';

type Entry = { request: SentinelCorrectionRequest; status?: SentinelCorrectionStatus; timer?: Timer };
type Preparation = Extract<InspectOperation, {kind: 'prepare_automatic_answer'}>;
type Prepared = { operation: Preparation; armed: Set<string>; sent: Set<string>; done: {promise: Promise<void>; resolve(): void} };
/** Only this live binding can authorize its custom messages; persisted/replayed entries fail closed. */
export class SentinelCorrection {
  private readonly entries = new Map<string, Entry>();
  private readonly asks = new Map<string, Prepared | null>();

  openAsk(toolCallId: string): void {
    if (this.asks.size < 32 && this.current()) this.asks.set(toolCallId, null);
  }

  prepareAnswer(operation: Preparation, signal: AbortSignal): InspectResult {
    const error = {kind: 'error', code: 'unavailable'} as const;
    const {toolCallId, expiresAt, field, values} = operation;
    if (signal.aborted || operation.policy !== routineAnswerPolicy || !this.current() || !this.asks.has(toolCallId) ||
        expiresAt <= Date.now() || expiresAt > Date.now() + 120_000) return error;
    const previous = this.asks.get(toolCallId);
    const names = Object.keys(values);
    if (!names.length || names.length > 4 || previous && JSON.stringify(previous.operation.values) !== JSON.stringify(values)) return error;
    if (field) {
      if (!previous || previous.operation.expiresAt !== expiresAt || !Object.hasOwn(values, field.name)) return error;
      if (field.stage === 'armed') previous.armed.add(field.name);
      else {
        if (!previous.armed.has(field.name)) return error;
        previous.sent.add(field.name);
        if (previous.sent.size === names.length) previous.done.resolve();
      }
    } else if (!previous || previous.armed.size === 0) {
      this.asks.set(toolCallId, {operation, armed: new Set(), sent: new Set(), done: Promise.withResolvers<void>()});
    } else return error;
    return {kind: operation.kind, sessionId: this.sessionId};
  }

  async markAnswer(event: ToolResultEvent): Promise<ToolResultEventResult | undefined> {
    if (event.toolName !== 'ask') return;
    const prepared = this.asks.get(event.toolCallId);
    try {
      if (!prepared?.armed.size || !this.current()) return;
      const content = event.content[0];
      const prefix = 'User answers:\n';
      const json = content?.type === 'text' && content.text.startsWith(prefix) ? content.text.slice(prefix.length).trim() : null;
      let actual: Record<string, unknown> = {};
      if (json && !event.isError && !(event.details && typeof event.details === 'object' && 'timedOut' in event.details && event.details.timedOut === true)) {
        try {
          const result: unknown = JSON.parse(json);
          if (result && typeof result === 'object' && !Array.isArray(result)) actual = result as Record<string, unknown>;
        } catch { /* Native formatting with additional result text is not confirmation of specific values. */ }
      }
      const expected = prepared.operation.values;
      const candidates = Object.keys(expected).filter(key => Object.hasOwn(actual, key) && JSON.stringify(actual[key]) === JSON.stringify(expected[key]));
      if (prepared.armed.size !== prepared.sent.size) {
        const timeout = Promise.withResolvers<void>();
        const timer = setTimeout(timeout.resolve, Math.max(0, Math.min(1000, prepared.operation.expiresAt - Date.now())));
        try {
          await Promise.race([prepared.done.promise, timeout.promise]);
        } finally { clearTimeout(timer); }
      }
      const fields = candidates.filter(key => prepared.sent.has(key));
      if (!this.current() || this.asks.get(event.toolCallId) !== prepared) return;
      const attempted = [...prepared.sent].filter(key => !fields.includes(key));
      const possible = [...prepared.armed].filter(key => !prepared.sent.has(key) && (candidates.includes(key) || !Object.hasOwn(actual, key)));
      if (!fields.length && !attempted.length && !possible.length) return;
      const selected = fields.length ? `Sentinel selected these fields automatically: ${fields.join(', ')}. ` : '';
      const unconfirmed = attempted.length ? `Sentinel sent input for ${attempted.join(', ')}, but those final values are not confirmed as automatic. ` : '';
      const uncertain = possible.length ? `Possibly automatic, not confirmed: ${possible.join(', ')}. ` : '';
      const notice = `${selected}${unconfirmed}${uncertain}This is not the owner's approval. Ask the owner before deployment, release, deletion, reset, overwrite, data migration, spending, any credential or permission action, force-push or remote branch changes, production changes, sending anything to other people, installation, machine settings changes, or work outside the authorized scope.`;
      return { content: json ? [{type: 'text', text: `${notice}\n${json}`}, ...event.content.slice(1)] :
          [{type: 'text', text: notice}, ...event.content],
        details: { ...(event.details && typeof event.details === 'object' ? event.details : {}),
          sentinelAutomatic: {policy: prepared.operation.policy, submitted: actual, fields, ...(possible.length ? {possible} : {})} } };
    } finally { this.asks.delete(event.toolCallId); }
  }
  constructor(private readonly pi: ExtensionAPI, private readonly current: () => boolean,
    private readonly sessionId: string, private readonly instanceId: string,
    private readonly report: (requestId: string, status: SentinelCorrectionStatus) => void) {}

  request(request: SentinelCorrectionRequest): void {
    const duplicate = this.entries.get(request.requestId);
    if (duplicate) { if (duplicate.status) this.report(request.requestId, duplicate.status); return; }
    // Keep terminal entries until rebinding too: an id must never acquire new authority.
    if (this.entries.size >= 256) { this.report(request.requestId, 'unavailable'); return; }
    const entry: Entry = { request };
    this.entries.set(request.requestId, entry);
    if (!this.current() || request.sessionId !== this.sessionId || request.instanceId !== this.instanceId) {
      this.finish(entry, 'unavailable'); return;
    }
    if (request.expiresAt <= Date.now()) { this.finish(entry, 'expired'); return; }
    entry.timer = setTimeout(() => this.finish(entry, 'expired'), Math.min(2_147_483_647, request.expiresAt - Date.now()));
    try {
      this.pi.sendMessage({ customType: 'sentinel:correction', content: request.text, display: true,
        details: { requestId: request.requestId, instanceId: this.instanceId, sessionId: this.sessionId } }, { deliverAs: 'steer' });
    } catch { this.finish(entry, 'unavailable'); }
  }
  cancel(requestId: string): void { const entry = this.entries.get(requestId); if (entry) this.finish(entry, 'cancelled'); }
  cancelPending(): void { for (const entry of this.entries.values()) if (!entry.status) this.finish(entry, 'cancelled'); }
  close(): void { for (const entry of this.entries.values()) { this.finish(entry, 'unavailable'); clearTimeout(entry.timer); } }
  filter<T>(messages: T[]): T[] {
    return messages.filter(message => {
      if (!message || typeof message !== 'object' || !('customType' in message) || message.customType !== 'sentinel:correction') return true;
      if (!('details' in message) || !message.details || typeof message.details !== 'object' || !('requestId' in message.details)) return false;
      const id = message.details.requestId;
      const entry = typeof id === 'string' ? this.entries.get(id) : undefined;
      if (!entry) return false;
      if (!this.current()) { this.finish(entry, 'unavailable'); return false; }
      if (entry.request.expiresAt <= Date.now()) { this.finish(entry, 'expired'); return false; }
      if (entry.status && entry.status !== 'context_admitted') return false;
      if (!('sessionId' in message.details) || message.details.sessionId !== this.sessionId ||
        !('instanceId' in message.details) || message.details.instanceId !== this.instanceId ||
        !('content' in message) || message.content !== entry.request.text) return false;
      this.finish(entry, 'context_admitted');
      return true;
    });
  }
  private finish(entry: Entry, status: SentinelCorrectionStatus): void {
    const previous = entry.status;
    if (previous === status || previous && previous !== 'context_admitted') return;
    entry.status = status;
    if (status !== 'context_admitted') clearTimeout(entry.timer);
    this.report(entry.request.requestId, status);
  }
}
