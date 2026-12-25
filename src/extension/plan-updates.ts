import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@oh-my-pi/pi-coding-agent";

const EDIT = "user_todo_edit";
const UPDATE = "autobot:plan-update";
const FIELD = "autobotPlanUpdates";
const MAX_UPDATE_CHARS = 24_000;

type PlanUpdate = { id: string; requestId: string; afterId: string; time: string; phases: unknown };

/** Mirror edits that lack a wire-visible todo result, without changing the native plan or model context. */
export function installPlanUpdates(pi: ExtensionAPI, eligible: (ctx: ExtensionContext) => boolean): void {
  let scope: { sessionId: string; clear(): void } | null = null;
  let leaf: string | null = null;
  let requestId: string | null = null;
  let afterId: string | null = null;
  const pending = new Map<string, PlanUpdate>();

  function reset(): void {
    leaf = requestId = afterId = null;
    pending.clear();
  }

  function scan(ctx: ExtensionContext): void {
    const manager = ctx.sessionManager;
    const latest = manager.getLeafId();
    if (latest === leaf) return;
    const tail: SessionEntry[] = [];
    let cursor = latest;
    while (cursor !== null && cursor !== leaf) {
      const entry = manager.getEntry(cursor);
      if (!entry || entry.type === "reset_boundary") { cursor = null; break; }
      tail.push(entry);
      cursor = entry.parentId;
    }
    if (cursor !== leaf) reset();
    leaf = latest;
    for (let i = tail.length - 1; i >= 0; i--) {
      const entry = tail[i]!;
      if ((entry.type === "message" && entry.message.role === "user" && !entry.message.synthetic) ||
          (entry.type === "custom_message" && entry.customType === "collab-prompt" && entry.display)) requestId = afterId = entry.id;
      if (entry.type === "custom" && entry.customType === EDIT && requestId !== null && afterId !== null) {
        const phases = (entry.data as { phases?: unknown } | undefined)?.phases;
        if (Array.isArray(phases)) {
          const update = { id: entry.id, requestId, afterId, time: entry.timestamp, phases };
          pending.set(entry.id, JSON.stringify(update).length > MAX_UPDATE_CHARS ? { ...update, phases: null } : update);
        }
      }
      let updates: unknown;
      if (entry.type === "custom_message" && entry.customType === UPDATE) updates = entry.details;
      if (entry.type === "message" && entry.message.role === "toolResult") {
        const { toolName, details, isError } = entry.message;
        const metadata = details as Record<string, unknown> | undefined;
        if (toolName === "todo" && !isError && metadata?.op !== "view" && Array.isArray(metadata?.phases)) afterId = entry.id;
        updates = metadata?.[FIELD];
      }
      if (Array.isArray(updates)) for (const update of updates) if (typeof update?.id === "string") pending.delete(update.id);
    }
  }

  function batch(): PlanUpdate[] {
    const result: PlanUpdate[] = [];
    let size = 0;
    for (const update of pending.values()) {
      size += JSON.stringify(update).length + 1;
      if (result.length && size > MAX_UPDATE_CHARS) break;
      result.push(update);
    }
    return result;
  }

  function stop(): void {
    scope?.clear();
    scope = null;
    reset();
  }

  function start(ctx: ExtensionContext): void {
    stop();
    if (!eligible(ctx) || ctx.agent.kind !== "main") return;
    const sessionId = ctx.sessionManager.getSessionId();
    const timer = ctx.setInterval(() => {
      if (ctx.sessionManager.getSessionId() !== sessionId || !ctx.isIdle()) return;
      scan(ctx);
      if (!pending.size) return;
      pi.sendMessage({ customType: UPDATE, content: "Todo plan updated.", display: true,
        excludeFromContext: true, details: batch() }, { triggerTurn: false });
    }, 500);
    scope = { sessionId, clear: () => ctx.clearTimer(timer) };
  }

  pi.on("session_start", (_event, ctx) => start(ctx));
  pi.on("session_switch", (_event, ctx) => start(ctx));
  pi.on("session_branch", (_event, ctx) => start(ctx));
  pi.on("session_shutdown", stop);
  pi.on("tool_result", (event, ctx) => {
    if (!scope || ctx.agent.kind !== "main" || event.toolName !== "eval" ||
        scope.sessionId !== ctx.sessionManager.getSessionId()) return;
    scan(ctx);
    if (!pending.size || (event.details !== undefined && (!event.details || typeof event.details !== "object" || Array.isArray(event.details)))) return;
    // Result details are journaled and replicated. The script's provider-facing result is unchanged.
    return { details: { ...event.details as object | undefined, [FIELD]: batch() } };
  });
}
