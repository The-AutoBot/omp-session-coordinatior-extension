import { z } from "zod";
import { pcIdSchema, sessionIdSchema } from "./notification-schema";

export const MAX_OPEN_OPTIONAL_QUESTIONS = 5;
export const OPTIONAL_QUESTION_PAGE_SIZE = 20;
export const OPTIONAL_QUESTION_ACTION_BYTES = 8 * 1024;
export const OPTIONAL_QUESTION_PAGE_BYTES = 1024 * 1024;
export const optionalQuestionIdSchema = z.string().uuid();
const answerText = z.string().trim().min(1).max(1000);
const optionText = z.string().trim().min(1).max(160);
const questionContent = z.object({
  question: z.string().trim().min(1).max(800),
  options: z.array(optionText).min(2).max(5).refine(options => new Set(options).size === options.length).optional(),
  recommendation: answerText,
  meanwhile: z.string().trim().min(1).max(800),
});
export const optionalQuestionCommandSchema = z.discriminatedUnion("action", [
  questionContent.extend({ action: z.literal("ask"), id: optionalQuestionIdSchema }).strict(),
  z.object({ action: z.literal("withdraw"), id: optionalQuestionIdSchema }).strict(),
]);
export type OptionalQuestionCommand = z.infer<typeof optionalQuestionCommandSchema>;

const resultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), id: optionalQuestionIdSchema }),
  z.object({ status: z.literal("withdrawn"), id: optionalQuestionIdSchema }),
  z.object({ status: z.literal("refused"), reason: z.enum(["limit", "conflict", "not_found", "closed", "unavailable"]) }),
]);
export type OptionalQuestionResult = z.infer<typeof resultSchema>;
export const optionalQuestionCommandFrameSchema = z.object({
  type: z.literal("optional_question"), requestId: optionalQuestionIdSchema,
  journalId: optionalQuestionIdSchema, command: optionalQuestionCommandSchema,
}).strict();
export const optionalQuestionResultFrameSchema = z.object({
  type: z.literal("optional_question_result"), requestId: optionalQuestionIdSchema, result: resultSchema,
}).strict();
export const optionalQuestionBindFrameSchema = z.object({
  type: z.literal("optional_question_bind"), journalId: optionalQuestionIdSchema,
}).strict();
export const optionalQuestionDeliveryFrameSchema = z.object({
  type: z.literal("optional_question_delivery"), journalId: optionalQuestionIdSchema,
  id: optionalQuestionIdSchema, attemptId: optionalQuestionIdSchema, question: questionContent.shape.question, answer: answerText,
  mode: z.enum(["working", "wake", "reconcile"]),
}).strict();
export type OptionalQuestionDelivery = z.infer<typeof optionalQuestionDeliveryFrameSchema>;
export const optionalQuestionReceiptFrameSchema = z.object({
  type: z.literal("optional_question_receipt"), journalId: optionalQuestionIdSchema, id: optionalQuestionIdSchema,
  attemptId: optionalQuestionIdSchema,
  status: z.enum(["sent", "late"]),
}).strict();
export type OptionalQuestionReceipt = z.infer<typeof optionalQuestionReceiptFrameSchema>;

const statusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("open"), answer: z.null() }),
  z.object({ status: z.literal("withdrawn"), answer: z.null() }),
  z.object({ status: z.literal("waiting"), answer: answerText }),
  z.object({ status: z.literal("late"), answer: answerText }),
  z.object({ status: z.literal("sent"), answer: answerText }),
]);
const questionRecordSchema = z.intersection(questionContent.extend({
  pcId: pcIdSchema, id: optionalQuestionIdSchema, sessionId: sessionIdSchema,
  sessionName: z.string().min(1).max(200), createdAt: z.iso.datetime({ precision: 3 }),
  target: z.enum(["working", "idle", "not_connected", "replaced"]),
}), statusSchema);
export type OptionalQuestion = z.infer<typeof questionRecordSchema>;
export const optionalQuestionPageSchema = z.object({
  pcName: z.string().min(1).max(200),
  questions: z.array(questionRecordSchema).max(OPTIONAL_QUESTION_PAGE_SIZE),
  nextCursor: z.number().int().positive().nullable(),
});
export type OptionalQuestionPage = z.infer<typeof optionalQuestionPageSchema>;
export const optionalQuestionActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("answer"), id: optionalQuestionIdSchema, answer: answerText }).strict(),
  z.object({ action: z.literal("send"), id: optionalQuestionIdSchema }).strict(),
]);
export type OptionalQuestionAction = z.infer<typeof optionalQuestionActionSchema>;
export const optionalQuestionActionResultSchema = z.object({
  updated: z.boolean(), question: questionRecordSchema,
});

export function readOptionalQuestionQuery(params: URLSearchParams, method: string) {
  for (const key of params.keys()) {
    if ((key !== "pcId" && key !== "before") || params.getAll(key).length !== 1) return null;
  }
  const pc = pcIdSchema.safeParse(params.get("pcId"));
  if (!pc.success) return null;
  const before = params.get("before");
  if (before === null) return { pcId: pc.data, before: null };
  const cursor = Number(before);
  return method === "GET" && Number.isSafeInteger(cursor) && cursor > 0 && String(cursor) === before
    ? { pcId: pc.data, before: cursor } : null;
}
