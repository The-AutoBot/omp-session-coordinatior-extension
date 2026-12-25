import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  optionalQuestionCommandSchema, optionalQuestionIdSchema, type OptionalQuestionCommand,
  type OptionalQuestionDelivery, type OptionalQuestionReceipt, type OptionalQuestionResult,
} from "../shared/optional-questions";
import { SessionBusError } from "./session-bus-client";

const JOURNAL_ID = "optional-question:journal";
const OWNER_ANSWER = "optional-question:owner-answer";
const refusals = {
  limit: "There are already five open optional questions in this session. Keep working, or withdraw a question you no longer need.",
  conflict: "This ID already belongs to a different optional question or session.",
  not_found: "This session has no optional question with that ID.",
  closed: "The question is already closed. The existing reply, if any, was not changed.",
  unavailable: "The coordinator could not save the optional question.",
} satisfies Record<Extract<OptionalQuestionResult, { status: "refused" }>["reason"], string>;

type Bus = {
  bindOptionalQuestions(journalId: string): void;
  optionalQuestion(journalId: string, command: OptionalQuestionCommand): Promise<OptionalQuestionResult>;
  optionalQuestionReceipt(frame: OptionalQuestionReceipt): void;
};

export class OptionalQuestionSession {
  private journalId: string | undefined;
  private readonly delivered = new Set<string>();
  private readonly pending = new Map<string, OptionalQuestionDelivery>();
  private journalCursor: string | undefined;

  constructor(private readonly pi: ExtensionAPI, private readonly ctx: ExtensionContext, private readonly bus: Bus) {
    if (!ctx.sessionManager.getSessionFile()) return;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === JOURNAL_ID) {
        const id = optionalQuestionIdSchema.safeParse(entry.data);
        if (id.success) this.journalId = id.data;
      } else if (entry.type === "custom_message" && entry.customType === OWNER_ANSWER && typeof entry.details === "string") {
        this.delivered.add(entry.details);
      }
    }
  }

  bind(): void {
    if (this.journalId) this.bus.bindOptionalQuestions(this.journalId);
  }

  command(command: OptionalQuestionCommand): Promise<OptionalQuestionResult> {
    if (!this.ctx.sessionManager.getSessionFile() || (command.action === "withdraw" && !this.journalId)) {
      throw new SessionBusError("not-registered");
    }
    if (!this.journalId) {
      const journalId = crypto.randomUUID();
      this.pi.appendEntry(JOURNAL_ID, journalId);
      this.journalId = journalId;
    }
    return this.bus.optionalQuestion(this.journalId, command);
  }

  deliver(frame: OptionalQuestionDelivery): void {
    if (frame.journalId !== this.journalId) return;
    if (this.delivered.has(frame.id)) {
      this.receipt(frame, "sent");
      return;
    }
    if (this.pending.has(frame.id)) return;
    const idle = this.ctx.isIdle();
    if (frame.mode === "reconcile" || (frame.mode === "working" && idle)) {
      this.receipt(frame, "late");
      return;
    }
    if (this.pending.size === 0) this.journalCursor = this.ctx.sessionManager.getLeafId() ?? undefined;
    this.pending.set(frame.id, frame);
    const content = `The owner replied to optional question ${frame.id}.\nAgent's question: ${JSON.stringify(frame.question)}\nOwner's answer: ${JSON.stringify(frame.answer)}`;
    // Custom asides enter the next native step without using the user-prompt abort path for `ask`.
    const message = { customType: OWNER_ANSWER, attribution: "user" as const, display: true, content, details: frame.id };
    this.pi.sendMessage(message, idle ? { triggerTurn: true } : { deliverAs: "aside" });
  }

  confirmDelivery(message?: { role: string; customType?: string; details?: unknown }): void {
    if (this.pending.size === 0 || (message && (message.role !== "custom" || message.customType !== OWNER_ANSWER))) return;
    const manager = this.ctx.sessionManager;
    const leaf = manager.getLeafEntry();
    for (let entry = leaf; entry && entry.id !== this.journalCursor && this.pending.size > 0;
      entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
      if (entry.type !== "custom_message" || entry.customType !== OWNER_ANSWER || typeof entry.details !== "string") continue;
      const frame = this.pending.get(entry.details);
      if (!frame) continue;
      this.delivered.add(frame.id);
      this.pending.delete(frame.id);
      this.receipt(frame, "sent");
    }
    this.journalCursor = leaf?.id;
  }

  private receipt({ journalId, id, attemptId }: OptionalQuestionDelivery, status: OptionalQuestionReceipt["status"]): void {
    this.bus.optionalQuestionReceipt({ type: "optional_question_receipt", journalId, id, attemptId, status });
  }
}

export function installOptionalQuestionTool(pi: ExtensionAPI, binding: (ctx: ExtensionContext) => OptionalQuestionSession | undefined) {
  pi.on("message_end", (event, ctx) => binding(ctx)?.confirmDelivery(event.message));
  pi.on("context", (_event, ctx) => binding(ctx)?.confirmDelivery());
  pi.on("agent_end", (_event, ctx) => binding(ctx)?.confirmDelivery());
  pi.registerTool({
    name: "ask_later",
    label: "Ask Later",
    description: "Ask the owner about a decision that does not need to stop your work. Supply a question, 2 to 5 distinct options or omit options for free text, your recommendation, and what you will do meanwhile. Continue immediately with the recommendation; never wait or poll. An answer may arrive as new owner input. Never use this for approvals, including deploy, delete, spend, credentials, force-push, production, or wider scope. Use the normal blocking question for those and never proceed without the required approval. Set requiresApproval to true if the question requires approval and this tool will refuse it. To withdraw a question you no longer need, pass action 'withdraw' and its returned id. Do not include secrets.",
    parameters: pi.arktype({
      "action?": "'ask'", question: "string", "options?": "string[]", recommendation: "string", meanwhile: "string",
      "requiresApproval?": "boolean", "id?": "string",
    }).or(pi.arktype({ action: "'withdraw'", id: "string" })),
    approval: () => "read",
    async execute(_toolCallId, input, signal, _onUpdate, ctx) {
      const reply = (text: string, details: object, isError = false) => ({ content: [{ type: "text" as const, text }], details, isError });
      if ("requiresApproval" in input && input.requiresApproval === true) {
        return reply("Use the normal blocking question for approvals. This question was not posted.", { status: "approval_required" }, true);
      }
      const id = input.id ?? crypto.randomUUID();
      const parsed = optionalQuestionCommandSchema.safeParse(input.action === "withdraw" ? input : {
        action: "ask", id, question: input.question, options: input.options,
        recommendation: input.recommendation, meanwhile: input.meanwhile,
      });
      if (!parsed.success) return reply("Supply a question, a recommendation, what you will do meanwhile, and either two to five distinct options or no options.", { status: "invalid" }, true);
      const session = binding(ctx);
      if (!session || signal?.aborted) return reply("Question not sent. Continue without waiting.", { status: "not_sent", id }, true);
      try {
        const result = await session.command(parsed.data);
        switch (result.status) {
          case "saved": return reply(`Question saved in the inbox. Continue now with your recommendation. Question ID: ${id}`, result);
          case "withdrawn": return reply("Optional question withdrawn.", result);
          case "refused": return reply(refusals[result.reason], result, true);
        }
      } catch (error) {
        const code = error instanceof SessionBusError ? error.code : undefined;
        if (code === "not-registered" || code === "too-many-pending-requests") {
          return reply("Question not sent. A connected, saved session is required. Continue without waiting.", { status: "not_sent", id }, true);
        }
        return reply(`The coordinator did not confirm the question update. Continue without waiting. If you retry, use the same id: ${id}`, { status: "unknown", id }, true);
      }
    },
  });
}
