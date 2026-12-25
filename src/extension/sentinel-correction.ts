import type { ExtensionAPI, ToolResultEvent, ToolResultEventResult } from '@oh-my-pi/pi-coding-agent';
import type { SentinelCorrectionRequest, SentinelCorrectionStatus } from '../shared/sentinel-correction';
import type { InspectOperation, InspectResult } from '../shared/session-consult';

type Entry = { request: SentinelCorrectionRequest; status?: SentinelCorrectionStatus; receipt?: SentinelCorrectionStatus; timer?: Timer };
/** Only this live binding can authorize its custom messages; persisted/replayed entries fail closed. */
export class SentinelCorrection {
  private readonly entries = new Map<string, Entry>();
  private readonly asks = new Map<string, Extract<InspectOperation, {kind: 'prepare_automatic_answer'}> | null>();

  openAsk(toolCallId: string): void {
    if (this.asks.size < 32 && this.current()) this.asks.set(toolCallId, null);
  }

  prepareAnswer(operation: Extract<InspectOperation, {kind: 'prepare_automatic_answer'}>, signal: AbortSignal): InspectResult {
    if (signal.aborted || !this.current() || !this.asks.has(operation.toolCallId) || operation.expiresAt <= Date.now() ||
      operation.expiresAt > Date.now() + 120_000 || !Object.keys(operation.values).length || Object.keys(operation.values).length > 4) {
      return {kind: 'error', code: 'unavailable'};
    }
    const previous = this.asks.get(operation.toolCallId);
    if (previous && JSON.stringify(previous.values) !== JSON.stringify(operation.values)) return {kind: 'error', code: 'unavailable'};
    this.asks.set(operation.toolCallId, operation);
    return {kind: operation.kind, sessionId: this.sessionId};
  }

  markAnswer(event: ToolResultEvent): ToolResultEventResult | undefined {
    if (event.toolName !== 'ask') return;
    const prepared = this.asks.get(event.toolCallId);
    this.asks.delete(event.toolCallId);
    if (!prepared || event.isError || event.content.length !== 1) return;
    const content = event.content[0];
    const prefix = 'User answers:\n';
    if (!content || content.type !== 'text' || !content.text.startsWith(prefix)) return;
    const json = content.text.slice(prefix.length).trim();
    let actual: unknown;
    try { actual = JSON.parse(json); } catch { return; }
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return;
    const keys = Object.keys(prepared.values);
    if (Object.keys(actual).length !== keys.length || keys.some(key => JSON.stringify((actual as Record<string, unknown>)[key]) !== JSON.stringify(prepared.values[key]))) return;
    // OMP does not identify which guest (or local terminal) won a same-value race.
    return { content: [{type: 'text', text: `Sentinel automatic answer attempted. The submitted values match; this is not owner approval.\n${json}`}],
      details: { ...(event.details && typeof event.details === 'object' ? event.details : {}), sentinelAutomatic: true } };
  }
  constructor(private readonly pi: ExtensionAPI, private readonly current: () => boolean,
    private readonly sessionId: string, private readonly instanceId: string,
    private readonly report: (requestId: string, status: SentinelCorrectionStatus) => void) {}

  request(request: SentinelCorrectionRequest): void {
    const duplicate = this.entries.get(request.requestId);
    if (duplicate) { if (duplicate.receipt) this.report(request.requestId, duplicate.receipt); return; }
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
    // Admission receipt is immutable, but cancellation still revokes subsequent context inclusion.
    const previous = entry.status;
    if (previous && previous !== 'context_admitted') return;
    entry.status = status;
    if (status !== 'context_admitted') clearTimeout(entry.timer);
    if (!previous) { entry.receipt = status; this.report(entry.request.requestId, status); }
  }
}
