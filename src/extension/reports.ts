import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { REPORT_BODY_BYTES, reportPublishSchema, type ReportPublish, type ReportPublishResult } from "../shared/reports";
import { SessionBusError } from "./session-bus-client";

const refusal = {
  invalid_report: "Use a title, a non-empty Markdown body, up to 8 short tags, and a valid schedule run ID if applicable.",
  too_large: "The Markdown body exceeds 64 KiB (UTF-8).",
  capacity: "Reports storage is full. Ask the owner to delete an old report.",
  id_conflict: "This report ID is already in use. Reuse it only with the original report content and session.",
  deleted: "The report was already deleted.",
  storage_unavailable: "The coordinator could not save this report.",
} satisfies Record<Extract<ReportPublishResult, { status: "refused" }>["reason"], string>;

type Result = ReportPublishResult | { status: "not_sent" | "unknown"; reportId: string };

export function installReportsTool(pi: ExtensionAPI, publish: (ctx: ExtensionContext, report: ReportPublish) => Promise<ReportPublishResult>) {
  pi.registerTool({
    name: "publish_report",
    label: "Publish Report",
    description: "Save a report for the PC owner in the coordinator's Reports page. Supply a title and Markdown body (up to 64 KiB UTF-8), and optionally tags and the schedule run ID provided by the scheduler. If the outcome is unknown, retry the same content using the returned reportId. Do not include credentials or secrets.",
    parameters: pi.arktype({ title: "string", body: "string", "tags?": "string[]", "scheduleRunId?": "string", "reportId?": "string" }),
    approval: () => "write",
    async execute(_toolCallId, { reportId = crypto.randomUUID(), ...input }, signal, _onUpdate, ctx) {
      const parsed = reportPublishSchema.safeParse({ ...input, id: reportId });
      if (!parsed.success || !input.body.trim()) return result({ status: "refused", reason: "invalid_report" });
      if (Buffer.byteLength(parsed.data.body) > REPORT_BODY_BYTES) return result({ status: "refused", reason: "too_large" });
      if (signal?.aborted) return result({ status: "not_sent", reportId });
      try {
        return result(await publish(ctx, parsed.data));
      } catch (error) {
        const code = error instanceof SessionBusError ? error.code : undefined;
        if (code === "not-registered" || code === "too-many-pending-requests") return result({ status: "not_sent", reportId });
        return result({ status: "unknown", reportId });
      }
    },
  });
}

function result(details: Result) {
  let text: string;
  switch (details.status) {
    case "saved": {
      const { pcId, id } = details.report;
      const href = `/?${new URLSearchParams({ view: "reports", reportPcId: pcId, reportId: id })}`;
      text = `${details.duplicate ? "Report already saved" : "Report saved"}: ${href}`;
      break;
    }
    case "refused": text = `Report refused. ${refusal[details.reason]}`; break;
    case "not_sent": text = `Report not sent. Check the session connection or retry after reconnecting. Report ID: ${details.reportId}`; break;
    case "unknown": text = `The coordinator did not confirm whether it saved the report. Retry the same content with reportId ${details.reportId}.`; break;
  }
  return { content: [{ type: "text" as const, text }], details, isError: details.status !== "saved" };
}
