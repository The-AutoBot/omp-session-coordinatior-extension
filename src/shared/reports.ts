import { z } from "zod";
import { pcIdSchema } from "./notification-schema";

export const REPORT_BODY_BYTES = 64 * 1024;
export const reportPublishSchema = z.object({
  id: z.string().uuid().transform(id => id.toLowerCase()),
  title: z.string().trim().min(1).max(160),
  body: z.string(),
  tags: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
  scheduleRunId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/).optional(),
}).strict();
export type ReportPublish = z.infer<typeof reportPublishSchema>;
export const reportPublishFrameSchema = z.object({
  type: z.literal("report_publish"), requestId: z.string().uuid(), report: reportPublishSchema,
}).strict();

const reportPublishResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), report: z.object({ pcId: pcIdSchema, id: reportPublishSchema.shape.id }), duplicate: z.boolean() }),
  z.object({ status: z.literal("refused"), reason: z.enum(["invalid_report", "too_large", "capacity", "id_conflict", "deleted", "storage_unavailable"]) }),
]);
export type ReportPublishResult = z.infer<typeof reportPublishResultSchema>;
export const reportResultFrameSchema = z.object({
  type: z.literal("report_result"), requestId: z.string().uuid(), result: reportPublishResultSchema,
}).strict();
