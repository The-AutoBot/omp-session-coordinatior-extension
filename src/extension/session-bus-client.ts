import { createMachineHandshakeHeaders } from "../shared/machine-auth";
import { NOTIFICATION_CAPACITY_ERROR_CODE } from "../shared/protocol";
import type { ReportPublish, ReportPublishResult } from "../shared/reports";
import type { OptionalQuestionCommand, OptionalQuestionDelivery, OptionalQuestionReceipt, OptionalQuestionResult } from "../shared/optional-questions";

import {
	automaticCollabDiagnosticSchema,
	type AgentMessage,
	type AutomaticCollabDiagnostic,
	type ClientFrame,
	type NotificationKind,
	type NotificationReadState,
	type NotificationRecord,
	type ServerFrame,
	type SessionDescriptor,
	type TerminalNotificationContext,
	serverFrameSchema,
	terminalNotificationFrameSchema,
  voiceHostCommandSchema,
  type VoiceHostCommand,
  type VoiceHostEvent,
} from "../shared/protocol";
import { type InputReceiptRequest, type InputReceiptResult, inputReceiptResultSchema } from "../shared/collab-input-receipts";
import { hostInspectResultSchema, type HostInspectOperation, type HostInspectResult, type InspectOperation, type InspectResult } from "../shared/session-consult";
import type { SentinelCorrectionRequest, SentinelCorrectionStatus } from "../shared/sentinel-correction";
import { managerOperationSchema, managerResultFrameSchema, managerBindProofSchema, type ManagerOperation, type ManagerResult } from "../shared/manager";
import type { z } from "zod";

const MAX_INBOX_MESSAGES = 100;
const MAX_PROCESSED_MESSAGE_IDS = 512;
const MAX_PENDING_REQUESTS = 64;
const MESSAGE_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_DELAY_MS = 250;
const RECONNECT_MAX_DELAY_MS = 10_000;
const RECONNECT_MAX_EXPONENT = 6;

export type SessionBusConnectionState = "stopped" | "connecting" | "registered" | "disconnected";

const SAFE_BUS_ERROR_CODES: Readonly<Record<string, true>> = {
	"connection-create-failed": true, "socket-error": true, "socket-not-open": true, "connection-closed": true,
	"registration-send-failed": true, "non-text-server-frame": true, "invalid-server-json": true, "invalid-server-frame": true,
	"invalid-voice-command": true, "request-timeout": true, "request-send-failed": true, "room-update-failed": true,
	"room-update-send-failed": true, "ack-send-failed": true, "collab-status-send-failed": true, "inbound-handling-failed": true,
	"input-state-send-failed": true, "presence-send-failed": true, "rename-send-failed": true, shutdown: true,
	"not-registered": true, "too-many-pending-requests": true, invalid_room: true, invalid_frame: true,
	registration_timeout: true, internal_error: true, authentication_failed: true, coordinator_required: true,
	sender_mismatch: true, participant_cannot_send_steer: true, message_expired: true, message_ttl_too_long: true,
	duplicate_message: true, pending_limit_reached: true, notification_rate_limited: true, notification_not_found: true,
	notification_capacity: true, "notification-payload-mismatch": true,
	participant_not_authorized: true, unknown_recipient: true,
};

/** Broker code strings are untrusted; only exact known codes may enter diagnostics. */
export function safeSessionBusErrorCode(code: string | undefined): string | undefined {
	return code === undefined ? undefined : Object.hasOwn(SAFE_BUS_ERROR_CODES, code) ? code : "unclassified-code";
}

export type SessionBusDiagnostic = Readonly<{
	level: "debug" | "info" | "warn";
	event: "session_bus_closed" | "session_bus_reconnect_scheduled" | "room_publication_queued" |
		"room_publication_acknowledged" | "room_publication_rejected" | "room_publication_cleared" |
		"room_publication_stale_generation";
	fields: Readonly<Record<string, boolean | number | string>>;
}>;

export interface ManagedTimers<TTimer> {
	setTimeout(callback: () => void, delayMs: number): TTimer;
	clearTimer(timer: TTimer): void;
}

export interface SessionBusClientOptions<TTimer> {
	url: string;
	machineKey: string;
	session: Omit<SessionDescriptor, "connectedAt">;
	allowSteer: boolean;
	interactiveRoot?: boolean;
  managementIdentity?: { managerId: string; launchId: string };
  scheduleRunId?: string;
	timers: ManagedTimers<TTimer>;
	onInboundMessage(message: AgentMessage): void | Promise<void>;
  onVoiceCommand?(command: VoiceHostCommand): void;
  onVoiceDisconnect?(): void;
  onInputReceipt?(request: InputReceiptRequest): Promise<InputReceiptResult>;
  inputReceiptAvailable?(): boolean;
  onInspect?(operation: HostInspectOperation, signal: AbortSignal): Promise<HostInspectResult>;
  onCorrection?(request: SentinelCorrectionRequest): void;
  onCorrectionCancel?(requestId: string): void;
  onManagerPrompt?(frame: Extract<ServerFrame,{type:"manager_owner_prompt"}>): void;
  onManagerInstruction?(frame: Extract<ServerFrame,{type:"manager_instruction"}>): void;
  onRoomInputReceiptAvailable?(room: SessionRoom): Promise<boolean>;
	onStatusChange?(status: SessionBusStatus): void;
	onDiagnostic?(diagnostic: SessionBusDiagnostic): void;
	onOptionalQuestionDelivery?(frame: OptionalQuestionDelivery): void;
}

export interface SessionBusStatus {
	state: SessionBusConnectionState;
	role: SessionDescriptor["role"];
	activeCoordinator: boolean;
	allowSteer: boolean;
	inboxSize: number;
	reconnectAttempt: number;
	rejectedSteerCount: number;
	lastErrorCode?: string;
}

export interface OutboundMessage {
	to: string;
	text: string;
	delivery: AgentMessage["delivery"];
	triggerTurn: boolean;
}

export class SessionBusError extends Error {
	public readonly code: string;

	public constructor(code: string) {
		super(`Session bus ${code}.`);
		this.name = "SessionBusError";
		this.code = code;
	}
}

/** A broker rejection of the exact serialized terminal payload, not a retryable transport failure. */
class InvalidTerminalNotificationError extends SessionBusError {
	public constructor() {
		super("invalid_frame");
	}
}

type CorrelatedServerFrame = Extract<
	ServerFrame,
	{
		type:
			| "sessions"
			| "accepted"
			| "room_updated"
			| "notification_accepted"
			| "notifications"
			| "notification_read"
			| "notification_session_read"
      | "session_inspect_response"
      | "report_result"
      | "optional_question_result";
	}
>;

type PendingRequest<TTimer> = {
	expectedType: CorrelatedServerFrame["type"];
	expectedNotificationId: string | undefined;
	invalidTerminalNotification: boolean;
	resolve(frame: CorrelatedServerFrame): void;
	reject(error: SessionBusError): void;
	timeout: TTimer;
};

export interface SessionRoom {
	readonly webLink: string;
	readonly expiresAt: string;
  readonly inputReceiptAvailable?: boolean;
}

type QueuedRoomPublication<TTimer> = {
	readonly room: SessionRoom | null;
	readonly revision: number;
	readonly resolve: () => void;
	readonly reject: (error: SessionBusError) => void;
	readonly timeout: TTimer;
};

type PendingTerminalNotification = {
  readonly context: TerminalNotificationContext | undefined;
  readonly kind: NotificationKind;
  sending: boolean;
  capacityRejected: boolean;
};

type HeaderCapableWebSocketConstructor = typeof WebSocket & {
	new (url: string, options: { headers: Readonly<Record<string, string>> }): WebSocket;
};

/** A session-scoped client for the central credential-free WSS /bus endpoint and loopback WS development. */
export class SessionBusClient<TTimer> {
  private managerPending = new Map<string, { resolve: (result: ManagerResult) => void; cancel: () => void }>();
  private managerConnectionId: string | undefined;
  private managerInstructionVersion: 1 | undefined;
  private sentinelAutomaticAnswerVersion: 1 | undefined;
  private optionalQuestionVersion: 1 | undefined;
  private reportPublishVersion: 1 | undefined;
  public managementConnectionId() { return this.registered ? this.managerConnectionId : undefined; }
  public managerProof(proof: z.infer<typeof managerBindProofSchema>): boolean {
    if (!this.registered || proof.connectionId !== this.managerConnectionId) return false;
    const checked = managerBindProofSchema.safeParse(proof);
    if (!checked.success || !this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(checked.data)); return true;
  }
  public managerRequest(raw: ManagerOperation, signal?: AbortSignal): Promise<ManagerResult> {
    const operation = managerOperationSchema.parse(raw);
    if (!this.registered || signal?.aborted) return Promise.resolve({ ok: false, code: "manager_unavailable" });
    if ((operation.kind === "owner_input" || operation.kind === "instruct") && this.managerInstructionVersion !== 1)
      return Promise.resolve({ ok: false, code: "activation_required" });
    if (this.managerPending.size >= MAX_PENDING_REQUESTS) return Promise.resolve({ ok: false, code: "capacity" });
    const requestId = crypto.randomUUID();
    const wire = JSON.stringify({ type: "manager_request", requestId, operation });
    if (Buffer.byteLength(wire, "utf8") > 512 * 1024) return Promise.resolve({ ok: false, code: "invalid_request" });
    const { promise, resolve } = Promise.withResolvers<ManagerResult>();
      const finish = (result: ManagerResult) => {
        if (result.ok && result.value.kind !== operation.kind) result = { ok: false, code: "invalid_request" };
        this.managerPending.delete(requestId); this.timers.clearTimer(timer); signal?.removeEventListener("abort", cancel); resolve(result);
      };
      const cancel = () => {
        try { this.socket?.send(JSON.stringify({ type: "manager_cancel", requestId })); } catch {}
        finish({ ok: false, code: "outcome_unknown" });
      };
      const delay = operation.kind === "inspect" ? operation.operation.kind === "question" ? 120_000 : 10_000 : 30_000;
      const timer = this.timers.setTimeout(cancel, delay);
      this.managerPending.set(requestId, { resolve: finish, cancel });
      signal?.addEventListener("abort", cancel, { once: true });
      try { this.socket!.send(wire); }
      catch { finish({ ok: false, code: "manager_unavailable" }); }
    return promise;
  }
	private readonly allowSteer: boolean;
	private readonly interactiveRoot: boolean;
	private lastRoomPublicationFailure: string | undefined;
	private readonly onInboundMessage: (message: AgentMessage) => void | Promise<void>;
	private readonly onOptionalQuestionDelivery: SessionBusClientOptions<TTimer>["onOptionalQuestionDelivery"];
	private readonly session: Omit<SessionDescriptor, "connectedAt">;
  private readonly onVoiceCommand: ((command: VoiceHostCommand) => void) | undefined;
  private readonly onVoiceDisconnect: (() => void) | undefined;
  private readonly onInputReceipt: SessionBusClientOptions<TTimer>["onInputReceipt"];
  private readonly inputReceiptAvailable: SessionBusClientOptions<TTimer>["inputReceiptAvailable"];
  private inputReceiptsInFlight = 0;
  private readonly onInspect: SessionBusClientOptions<TTimer>["onInspect"];
  private readonly onCorrection: SessionBusClientOptions<TTimer>["onCorrection"];
  private readonly onCorrectionCancel: SessionBusClientOptions<TTimer>["onCorrectionCancel"];
  private readonly onManagerPrompt: SessionBusClientOptions<TTimer>["onManagerPrompt"];
  private readonly onManagerInstruction: SessionBusClientOptions<TTimer>["onManagerInstruction"];
  private readonly pendingCorrections = new Set<string>();
  private readonly inspections = new Map<string, AbortController>();
  private readonly onRoomInputReceiptAvailable: SessionBusClientOptions<TTimer>["onRoomInputReceiptAvailable"];
	private readonly timers: ManagedTimers<TTimer>;
	private readonly machineKey: string;
	private readonly url: string;

	private activeCoordinator = false;
	private inbox: AgentMessage[] = [];
	private lastErrorCode: string | undefined;
	private pending = new Map<string, PendingRequest<TTimer>>();
	private processedMessageIds = new Set<string>();
	private processedMessageOrder: string[] = [];
	private reconnectAttempt = 0;
	private reconnectTimer: TTimer | undefined;
	private registered = false;
	private rejectedSteerCount = 0;
	private socket: WebSocket | undefined;
	private needsInput = false;
  private inputRevision = 0;
  private pendingToolApproval = false;
  private readonly managementIdentity: SessionBusClientOptions<TTimer>["managementIdentity"];
  private readonly scheduleRunId: string | undefined;
	private automaticCollabDiagnostic: AutomaticCollabDiagnostic | undefined;
	private terminalNotifications = new Map<string, PendingTerminalNotification>();
	private room: SessionRoom | null = null;
	private acknowledgedRoom: SessionRoom | null = null;
	private roomRevision = 0;
	private readonly queuedRoomPublications = new Set<QueuedRoomPublication<TTimer>>();
	private roomPublicationInFlight = false;
	private state: SessionBusConnectionState = "stopped";
	private stopped = true;
	private cancellationGeneration = 0;
	private readonly onStatusChange: ((status: SessionBusStatus) => void) | undefined;
	private readonly onDiagnostic: SessionBusClientOptions<TTimer>["onDiagnostic"];
	private bindingGeneration = 0;
	private handlingMessageIds = new Set<string>();

	public constructor(options: SessionBusClientOptions<TTimer>) {
		this.allowSteer = options.allowSteer;
    this.managementIdentity = options.managementIdentity;
    this.scheduleRunId = options.scheduleRunId;
		this.interactiveRoot = options.interactiveRoot === true;
		this.onInboundMessage = options.onInboundMessage;
		this.onOptionalQuestionDelivery = options.onOptionalQuestionDelivery;
    this.onVoiceCommand = options.onVoiceCommand;
    this.onVoiceDisconnect = options.onVoiceDisconnect;
    this.onInputReceipt = options.onInputReceipt;
    this.inputReceiptAvailable = options.inputReceiptAvailable;
    this.onInspect = options.onInspect;
    this.onCorrection = options.onCorrection;
    this.onCorrectionCancel = options.onCorrectionCancel;
    this.onManagerPrompt = options.onManagerPrompt;
    this.onManagerInstruction = options.onManagerInstruction;
    this.onRoomInputReceiptAvailable = options.onRoomInputReceiptAvailable;
		this.onStatusChange = options.onStatusChange;
		this.onDiagnostic = options.onDiagnostic;
		this.session = options.session;
		this.timers = options.timers;
		this.machineKey = options.machineKey;
    const url = new URL(options.url);
    if (this.interactiveRoot && options.onManagerInstruction) url.searchParams.set("managerInstructions", "1");
    if (this.interactiveRoot && this.onCorrection && this.onInspect) url.searchParams.set("sentinelAutomaticAnswer", "1");
    if (this.onInspect) url.searchParams.set("sessionWindow", "1");
    url.searchParams.set("optionalQuestions", "1");
    url.searchParams.set("reportPublish", "1");
    this.url = url.href;
	}

	public start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.connect();
	}

	public shutdown(): void {
		this.cancellationGeneration += 1;
    for (const pending of [...this.managerPending.values()]) pending.cancel();
    this.managerConnectionId = undefined;
    for (const controller of this.inspections.values()) controller.abort();
    this.inspections.clear();
    this.cancelPendingCorrections();
		this.terminalNotifications.clear();
		if (this.stopped) {
			this.room = null;
			this.acknowledgedRoom = null;
			this.roomRevision += 1;
			this.rejectQueuedRoomPublications("shutdown");
			return;
		}
		this.stopped = true;
		this.setNeedsInput(false);
    this.onVoiceDisconnect?.();
		void this.setRoom(null).catch(() => undefined);
		this.acknowledgedRoom = null;
		this.registered = false;
		this.activeCoordinator = false;
		this.state = "stopped";
		this.clearReconnectTimer();
		this.notifyStatusChange();
		this.rejectAllPending("shutdown");
		this.rejectQueuedRoomPublications("shutdown");

		const socket = this.socket;
		this.socket = undefined;
		if (socket !== undefined && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) {
			try {
				socket.close(1000, "session shutdown");
			} catch {
				// The socket is already terminal.
			}
		}
	}

	public getStatus(): SessionBusStatus {
		return {
			state: this.state,
			role: this.session.role,
			activeCoordinator: this.activeCoordinator,
			allowSteer: this.allowSteer,
			inboxSize: this.inbox.length,
			reconnectAttempt: this.reconnectAttempt,
			rejectedSteerCount: this.rejectedSteerCount,
			...(this.lastErrorCode === undefined ? {} : { lastErrorCode: this.lastErrorCode }),
		};
	}

	private notifyStatusChange(): void {
		this.onStatusChange?.(this.getStatus());
	}

	private diagnose(diagnostic: SessionBusDiagnostic): void {
		if (this.onDiagnostic === undefined) return;
		try {
			const fields: Record<string, boolean | number | string> = {
				...diagnostic.fields, bindingGeneration: this.bindingGeneration,
			};
			for (const key of Object.keys(fields)) {
				const value = fields[key];
				if (typeof value === "number") {
					if (!Number.isSafeInteger(value) || value < 0) delete fields[key];
					else fields[key] = Math.min(value, 1_000_000_000);
				}
			}
			this.onDiagnostic?.({ ...diagnostic, fields });
		} catch {
			// Native logger failures cannot affect transport or publication ordering.
		}
	}

	public getInbox(): AgentMessage[] {
		return this.inbox.map(message => ({ ...message }));
	}

	public setIdle(idle: boolean): void {
		if (this.session.idle === idle) return;
		this.session.idle = idle;
		if (!this.registered) return;
		try {
			this.sendFrame({ type: "presence", idle });
		} catch {
			this.lastErrorCode = "presence-send-failed";
			this.closeCurrentSocket();
		}
	}

	public setName(name: string): void {
		this.session.name = name;
		if (!this.registered) return;
		try {
			this.sendFrame({ type: "rename", name });
		} catch {
			this.lastErrorCode = "rename-send-failed";
			this.closeCurrentSocket();
		}
	}

	public setRoom(room: SessionRoom | null): Promise<void> {
		if (this.queuedRoomPublications.size >= MAX_PENDING_REQUESTS) {
			return Promise.reject(new SessionBusError("too-many-pending-requests"));
		}

		// The broker's clock is authoritative for lease acceptance, including replay.
		const publicationRoom = room === null ? null : { ...room };
		const roomRevision = this.roomRevision + 1;
		this.roomRevision = roomRevision;
		this.room = publicationRoom;
		const publication = this.queueRoomPublication(publicationRoom, roomRevision);
		this.flushQueuedRoomPublications();
		return publication;
	}

	public setNeedsInput(needsInput: boolean): void {
		if (this.needsInput === needsInput) return;
		this.needsInput = needsInput;
		this.publishInputState();
	}

  public setManagementState(inputRevision: number, pendingToolApproval: boolean): void {
    if (this.inputRevision === inputRevision && this.pendingToolApproval === pendingToolApproval) return;
    this.inputRevision = inputRevision;
    this.pendingToolApproval = pendingToolApproval;
    if (this.registered) this.sendFrame({ type: "management_state", inputRevision, pendingToolApproval });
  }

	public setAutomaticCollabDiagnostic(status: AutomaticCollabDiagnostic): void {
		const previousDiagnostic = this.automaticCollabDiagnostic;
		if (
			previousDiagnostic !== undefined &&
			previousDiagnostic.enabled === status.enabled &&
			previousDiagnostic.hostState === status.hostState &&
			previousDiagnostic.publicationState === status.publicationState &&
			previousDiagnostic.recoveryState === status.recoveryState &&
			previousDiagnostic.errorCode === status.errorCode &&
			previousDiagnostic.errorKind === status.errorKind &&
			previousDiagnostic.errorStage === status.errorStage
		) return;
		const parsed = automaticCollabDiagnosticSchema.safeParse(status);
		if (!parsed.success) return;
		this.automaticCollabDiagnostic = parsed.data;
		this.publishAutomaticCollabDiagnostic();
	}

	public async listSessions(): Promise<SessionDescriptor[]> {
		const requestId = crypto.randomUUID();
		const response = await this.request(requestId, { type: "list", requestId }, "sessions");
		return response.sessions.map(session => ({ ...session }));
	}

	public async sendMessage(input: OutboundMessage): Promise<{ messageId: string }> {
		if (!this.activeCoordinator && input.delivery === "steer") {
			throw new SessionBusError("participant-cannot-send-steer");
		}

		const now = new Date();
		const messageId = crypto.randomUUID();
		const requestId = crypto.randomUUID();
		const message: AgentMessage = {
			messageId,
			from: this.session.sessionId,
			to: input.to,
			text: input.text,
			delivery: input.delivery,
			triggerTurn: input.triggerTurn,
			createdAt: now.toISOString(),
			expiresAt: new Date(now.getTime() + MESSAGE_TTL_MS).toISOString(),
		};
		const response = await this.request(requestId, { type: "send", requestId, message }, "accepted");
		return { messageId: response.messageId };
	}

	/**
	 * Queues a terminal event until the broker acknowledges it. The caller owns the
	 * UUID, so retries after a connection loss preserve broker-level idempotency.
	 */
  public sendTerminalNotification(
    notificationId: string,
    kind: NotificationKind,
    context: TerminalNotificationContext | undefined = undefined,
  ): void {
    const normalizedNotificationId = notificationId.toLowerCase();
    const existing = this.terminalNotifications.get(normalizedNotificationId);
    if (existing !== undefined) {
      if (!existing.capacityRejected) return;
      // Only an explicit same-ID, same-payload call releases definitive rejection.
      const payload = (value: TerminalNotificationContext | undefined) =>
        JSON.stringify(value === undefined ? null : Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
      if (existing.kind !== kind || payload(existing.context) !== payload(context)) {
        throw new SessionBusError("notification-payload-mismatch");
      }
      this.retryRejectedTerminalNotification(normalizedNotificationId);
      return;
    }
    this.terminalNotifications.set(normalizedNotificationId, {
      context: context === undefined ? undefined : { ...context },
      kind,
      sending: false,
      capacityRejected: false,
    });
    this.flushTerminalNotifications();
  }

  /** Undefined means no retained capacity rejection, not proof of acknowledgement. */
  public getTerminalNotificationRejection(notificationId: string): typeof NOTIFICATION_CAPACITY_ERROR_CODE | undefined {
    return this.terminalNotifications.get(notificationId.toLowerCase())?.capacityRejected
      ? NOTIFICATION_CAPACITY_ERROR_CODE : undefined;
  }

  /** Local recovery inventory only; never include these IDs in diagnostics. */
  public getRejectedTerminalNotificationIds(): string[] {
    return [...this.terminalNotifications].filter(([, item]) => item.capacityRejected).map(([id]) => id);
  }

  /** Explicit recovery sends the retained original intent once, only while connected. */
  public retryRejectedTerminalNotification(notificationId: string): boolean {
    const notification = this.terminalNotifications.get(notificationId.toLowerCase());
    if (!this.registered || notification?.capacityRejected !== true) return false;
    notification.capacityRejected = false;
    this.flushTerminalNotifications();
    return true;
  }

  public async publishReport(report: ReportPublish): Promise<ReportPublishResult> {
    if (!this.registered || this.reportPublishVersion !== 1) throw new SessionBusError("unsupported_host");
    const requestId = crypto.randomUUID();
    const { result } = await this.request(requestId, { type: "report_publish", requestId, report }, "report_result");
    if (result.status === "saved" && (result.report.id !== report.id || result.report.pcId !== this.session.pcId)) {
      throw new SessionBusError("invalid-server-frame");
    }
    return result;
  }

  public async optionalQuestion(journalId: string, command: OptionalQuestionCommand): Promise<OptionalQuestionResult> {
    if (!this.registered || this.optionalQuestionVersion !== 1) return { status: "refused", reason: "unavailable" };
    const requestId = crypto.randomUUID();
    const { result } = await this.request(requestId, { type: "optional_question", requestId, journalId, command }, "optional_question_result");
    if (result.status !== "refused" && result.id !== command.id) throw new SessionBusError("invalid-server-frame");
    return result;
  }

  public bindOptionalQuestions(journalId: string): void {
    if (!this.registered || this.optionalQuestionVersion !== 1) return;
    try { this.sendFrame({ type: "optional_question_bind", journalId }); }
    catch { this.closeCurrentSocket(); }
  }

  public optionalQuestionReceipt(frame: OptionalQuestionReceipt): void {
    if (!this.registered || this.optionalQuestionVersion !== 1) return;
    try { this.sendFrame(frame); }
    catch { this.closeCurrentSocket(); }
  }

	public async listNotifications(readState: NotificationReadState, limit: number): Promise<NotificationRecord[]> {
		this.requireActiveCoordinator();
		const requestId = crypto.randomUUID();
		const response = await this.request(
			requestId,
			{ type: "notification_inbox", requestId, readState, limit },
			"notifications",
		);
		return response.notifications.map(notification => ({ ...notification }));
	}

	public async markNotificationRead(notificationId: string): Promise<void> {
		this.requireActiveCoordinator();
		const requestId = crypto.randomUUID();
		await this.request(
			requestId,
			{ type: "notification_read", requestId, notificationId: notificationId.toLowerCase() },
			"notification_read",
		);
	}

	/** Private human-view path: never queued or replayed after losing this binding. */
	public async markOwnSessionNotificationsRead(): Promise<number> {
		const socket = this.socket;
		const bindingGeneration = this.bindingGeneration;
		const sessionId = this.session.sessionId;
		const instanceId = this.session.instanceId;
		if (!this.interactiveRoot || !this.registered || this.stopped ||
			socket === undefined || socket.readyState !== WebSocket.OPEN) {
			throw new SessionBusError("not-registered");
		}
		const requestId = crypto.randomUUID();
		const response = await this.request(requestId, {
			type: "notification_session_read", requestId,
			expectedSessionId: sessionId, expectedInstanceId: instanceId,
		}, "notification_session_read");
		if (this.socket !== socket || this.bindingGeneration !== bindingGeneration ||
			this.stopped || !this.registered || response.sessionId !== sessionId) {
			throw new SessionBusError("connection-closed");
		}
		return response.updatedCount;
	}

	private connect(): void {
		if (this.stopped) return;
		const currentSocket = this.socket;
		if (currentSocket !== undefined && (currentSocket.readyState === WebSocket.CONNECTING || currentSocket.readyState === WebSocket.OPEN)) return;

		this.clearReconnectTimer();
		this.registered = false;
		this.activeCoordinator = false;
		this.state = "connecting";
		this.notifyStatusChange();

		let socket: WebSocket;
		try {
			const socketConstructor = globalThis.WebSocket as HeaderCapableWebSocketConstructor;
			socket = new socketConstructor(this.url, {
				headers: createMachineHandshakeHeaders(this.session.pcId, this.machineKey),
			});
		} catch {
			this.lastErrorCode = "connection-create-failed";
			this.rejectQueuedRoomPublications("connection-create-failed");
			this.state = "disconnected";
			this.scheduleReconnect();
			this.notifyStatusChange();
			return;
		}

		this.socket = socket;
		this.bindingGeneration += 1;
		socket.onopen = () => {
			if (this.socket !== socket || this.stopped) return;
			try {
				this.sendFrame({
					type: "register",
					session: { ...this.session, connectedAt: new Date().toISOString() },
          managementProtocol: 1,
          allowSteer: this.allowSteer,
          inputRevision: this.inputRevision,
          pendingToolApproval: this.pendingToolApproval,
          ...this.managementIdentity,
          ...(this.scheduleRunId ? { scheduleRunId: this.scheduleRunId } : {}),
          inputReceiptAvailable: !!this.onInputReceipt && this.inputReceiptAvailable?.() === true,
					interactiveRoot: this.interactiveRoot,
          sentinelCorrectionAvailable: this.interactiveRoot && !!this.onCorrection,
				});
			} catch {
				this.lastErrorCode = "registration-send-failed";
				this.closeCurrentSocket();
			}
		};
		socket.onmessage = event => {
			if (this.socket !== socket || this.stopped) return;
			this.handleRawServerFrame(event.data);
		};
		socket.onerror = () => {
			if (this.socket === socket && !this.stopped) {
				this.lastErrorCode = "socket-error";
				this.closeCurrentSocket();
			}
		};
		socket.onclose = event => {
			if (this.socket !== socket) return;
			this.diagnose({ level: "info", event: "session_bus_closed", fields: {
				closeCode: event.code, wasClean: event.wasClean,
				...(this.lastErrorCode === undefined ? {} : { errorCode: safeSessionBusErrorCode(this.lastErrorCode)! }),
			} });
			this.socket = undefined;
      this.managerConnectionId = undefined;
      for (const pending of [...this.managerPending.values()]) pending.cancel();
			this.registered = false;
      this.cancelPendingCorrections();
			this.activeCoordinator = false;
      this.onVoiceDisconnect?.();
			this.rejectAllPending("connection-closed");
      for (const controller of this.inspections.values()) controller.abort();
      this.inspections.clear();
			this.rejectQueuedRoomPublications("connection-closed");
			if (!this.stopped) {
				this.state = "disconnected";
				this.scheduleReconnect();
			}
			this.notifyStatusChange();
		};
	}

	private handleRawServerFrame(data: unknown): void {
		if (typeof data !== "string") {
			this.lastErrorCode = "non-text-server-frame";
			this.closeCurrentSocket();
			return;
		}
    // Preserve large ordinary consultation answers while bounding pre-JSON allocation.
    const wireBytes = Buffer.byteLength(data, "utf8");
    if (wireBytes > 2 * 1024 * 1024) { this.closeCurrentSocket(); return; }
		let rawFrame: unknown;
		try {
			rawFrame = JSON.parse(data);
		} catch {
			this.lastErrorCode = "invalid-server-json";
			this.closeCurrentSocket();
			return;
		}
    if (typeof rawFrame === "object" && rawFrame !== null && "type" in rawFrame && typeof rawFrame.type === "string" && rawFrame.type.startsWith("manager_")) {
      if (!this.registered) return;
      if (wireBytes > 512 * 1024) { this.closeCurrentSocket(); return; }
      const result = managerResultFrameSchema.safeParse(rawFrame);
      if (result.success) { this.managerPending.get(result.data.requestId)?.resolve(result.data.result); return; }
      if (this.managerInstructionVersion === 1) {
        const inbound = serverFrameSchema.safeParse(rawFrame);
        if (inbound.success && inbound.data.type === "manager_owner_prompt") this.onManagerPrompt?.(inbound.data);
        if (inbound.success && inbound.data.type === "manager_instruction") this.onManagerInstruction?.(inbound.data);
      }
      return;
    }
    if (typeof rawFrame === "object" && rawFrame !== null && "type" in rawFrame &&
        typeof rawFrame.type === "string" && rawFrame.type.startsWith("voice_")) {
      const command = voiceHostCommandSchema.safeParse(rawFrame);
      if (!command.success || !this.registered || !this.onVoiceCommand) {
        this.lastErrorCode = "invalid-voice-command";
        this.closeCurrentSocket();
        return;
      }
      this.onVoiceCommand(command.data);
      return;
    }
    if (typeof rawFrame === "object" && rawFrame !== null && "type" in rawFrame &&
        rawFrame.type === "input_receipt_request") {
      const parsed = serverFrameSchema.safeParse(rawFrame);
      if (!this.registered || !parsed.success || parsed.data.type !== "input_receipt_request") {
        this.lastErrorCode = "invalid-server-frame";
        this.closeCurrentSocket();
        return;
      }
      const socket = this.socket;
      const generation = this.bindingGeneration;
      const requestId = parsed.data.requestId;
      if (!this.onInputReceipt || this.inputReceiptsInFlight >= MAX_PENDING_REQUESTS) {
        socket?.send(JSON.stringify({ type: "input_receipt_result", requestId, result: { version: 1, status: "unavailable" } }));
        return;
      }
      this.inputReceiptsInFlight += 1;
      const receipt = parsed.data.receipt;
      void Promise.resolve().then(() => this.onInputReceipt!(receipt))
        .catch(() => ({ version: 1 as const, status: "unavailable" as const })).then(result => {
        if (socket !== this.socket || generation !== this.bindingGeneration || !this.registered ||
            socket?.readyState !== WebSocket.OPEN) return;
        const checked = inputReceiptResultSchema.safeParse(result);
        socket.send(JSON.stringify({ type: "input_receipt_result", requestId,
          result: checked.success ? checked.data : { version: 1, status: "unavailable" } }));
      }).catch(() => { /* A receipt response failure must never fabricate an acknowledgement. */ })
        .finally(() => { this.inputReceiptsInFlight -= 1; });
      return;
    }
		const parsed = serverFrameSchema.safeParse(rawFrame);
		if (!parsed.success) {
			this.lastErrorCode = "invalid-server-frame";
			this.closeCurrentSocket();
			return;
		}
		this.handleServerFrame(parsed.data);
	}

  public managerInstructionReceipt(frame: Extract<ClientFrame,{type:"manager_instruction_receipt"}>): void {
    if (this.registered && this.managerInstructionVersion === 1) this.sendFrame(frame);
  }
  public correctionResult(requestId: string, status: SentinelCorrectionStatus): void {
    this.pendingCorrections.delete(requestId);
    if (!this.registered) return;
    try { this.sendFrame({ type: "sentinel_correction_result", requestId, status }); } catch { /* disconnected bindings fail closed */ }
  }

	private handleServerFrame(frame: ServerFrame): void {
		switch (frame.type) {
      case "sentinel_correction_request":
        if (!this.registered || this.pendingCorrections.size >= MAX_PENDING_REQUESTS && !this.pendingCorrections.has(frame.requestId)) { this.correctionResult(frame.requestId, "unavailable"); return; }
        if (this.interactiveRoot && this.onCorrection) {
          this.pendingCorrections.add(frame.requestId);
          try { this.onCorrection(frame); } catch { this.correctionResult(frame.requestId, "unavailable"); }
        } else this.correctionResult(frame.requestId, "unsupported_host");
        return;
      case "sentinel_correction_cancel":
        this.pendingCorrections.delete(frame.requestId);
        this.onCorrectionCancel?.(frame.requestId);
        return;
      case "session_inspect_cancel":
        this.inspections.get(frame.requestId)?.abort();
        return;
      case "session_inspect_request": {
        if (!this.registered || (frame.operation.kind === "prepare_automatic_answer" && this.sentinelAutomaticAnswerVersion !== 1)) return;
        const socket = this.socket;
        const controller = new AbortController();
        if (this.inspections.has(frame.requestId)) return;
        this.inspections.set(frame.requestId, controller);
        void Promise.resolve().then(() => this.onInspect
          ? this.onInspect(frame.operation, controller.signal)
          : { kind: "error" as const, code: "unsupported_host" as const })
          .catch(() => ({ kind: "error" as const, code: "unavailable" as const }))
          .then(result => {
            if (controller.signal.aborted || socket !== this.socket || !this.registered) return;
            const checked = hostInspectResultSchema.safeParse(result);
            this.sendFrame({ type: "session_inspect_result", requestId: frame.requestId,
              result: checked.success ? checked.data : { kind: "error", code: "unavailable" } });
          }).catch(() => undefined).finally(() => this.inspections.delete(frame.requestId));
        return;
      }
      case "session_inspect_response":
        this.resolvePending(frame);
        return;
			case "registered": {
				this.registered = true;
        this.managerConnectionId = frame.managementConnectionId;
        this.managerInstructionVersion = frame.managerInstructionVersion;
        this.sentinelAutomaticAnswerVersion = frame.sentinelAutomaticAnswerVersion;
        this.optionalQuestionVersion = frame.optionalQuestionVersion;
        this.reportPublishVersion = frame.reportPublishVersion;
				this.activeCoordinator = frame.coordinator;
				this.reconnectAttempt = 0;
				this.lastErrorCode = undefined;
				this.state = "registered";
				this.notifyStatusChange();
				this.publishActiveRegistrationState();
				return;
			}
			case "sessions":
			case "accepted":
			case "room_updated":
			case "notification_accepted":
			case "notifications":
			case "notification_read":
			case "notification_session_read":
      case "report_result":
      case "optional_question_result":
				this.resolvePending(frame);
				return;
      case "optional_question_delivery":
        if (this.registered && this.optionalQuestionVersion === 1) this.onOptionalQuestionDelivery?.(frame);
        return;
			case "message":
				void this.handleInboundMessage(frame.message);
				return;
			case "error":
				this.lastErrorCode = frame.code;
				if (frame.code === "invalid_frame") {
					// The broker cannot correlate a malformed frame. Reject only requests
					// whose exact outgoing terminal payload is independently proven invalid.
					for (const [requestId, pending] of this.pending) {
						if (pending.invalidTerminalNotification &&
							(frame.requestId === undefined || frame.requestId === requestId)) {
							this.rejectPending(requestId, frame.code);
						}
					}
				}
				if (frame.requestId !== undefined) {
					this.rejectPending(frame.requestId, frame.code);
					return;
				}
				this.closeCurrentSocket();
				return;
		}
	}

	private async handleInboundMessage(message: AgentMessage): Promise<void> {
		if (this.processedMessageIds.has(message.messageId)) {
			this.acknowledge(message.messageId);
			return;
		}
		if (this.handlingMessageIds.has(message.messageId)) return;
		this.handlingMessageIds.add(message.messageId);
		try {
			if (this.isExpired(message)) {
				this.rememberProcessedMessage(message.messageId);
				this.acknowledge(message.messageId);
				return;
			}
			if (message.delivery === "steer" && !this.allowSteer) {
				this.rejectedSteerCount += 1;
				this.rememberProcessedMessage(message.messageId);
				this.acknowledge(message.messageId);
				return;
			}

			await this.onInboundMessage(message);
			this.addToInbox(message);
			this.rememberProcessedMessage(message.messageId);
			this.acknowledge(message.messageId);
		} catch {
			this.lastErrorCode = "inbound-handling-failed";
			// Leave the broker copy unacknowledged and reconnect for redelivery.
			this.closeCurrentSocket();
		} finally {
			this.handlingMessageIds.delete(message.messageId);
		}
	}


	private isExpired(message: AgentMessage): boolean {
		const expiresAt = Date.parse(message.expiresAt);
		return Number.isNaN(expiresAt) || expiresAt <= Date.now();
	}


	private addToInbox(message: AgentMessage): void {
		this.inbox.push(message);
		if (this.inbox.length > MAX_INBOX_MESSAGES) this.inbox.shift();
	}

	private rememberProcessedMessage(messageId: string): void {
		this.processedMessageIds.add(messageId);
		this.processedMessageOrder.push(messageId);
		if (this.processedMessageOrder.length > MAX_PROCESSED_MESSAGE_IDS) {
			const oldestMessageId = this.processedMessageOrder.shift();
			if (oldestMessageId !== undefined) this.processedMessageIds.delete(oldestMessageId);
		}
	}

	private acknowledge(messageId: string): void {
		if (!this.registered) return;
		try {
			this.sendFrame({ type: "ack", messageId });
		} catch {
			this.lastErrorCode = "ack-send-failed";
			this.closeCurrentSocket();
		}
	}

	private async publishRoom(room: SessionRoom | null, roomRevision: number): Promise<void> {
		const requestId = crypto.randomUUID();
		const socket = this.socket;
		try {
      const inputReceiptAvailable = room !== null && (this.onRoomInputReceiptAvailable
        ? await this.onRoomInputReceiptAvailable(room).catch(() => false)
        : room.inputReceiptAvailable === true);
      if (socket !== this.socket || !this.registered) throw new SessionBusError("not-registered");
			await this.request(
				requestId,
        { type: "room_update", requestId,
          room: room === null ? null : { webLink: room.webLink, expiresAt: room.expiresAt }, inputReceiptAvailable },
				"room_updated",
			);
			if (this.socket === socket) {
				const changed = this.acknowledgedRoom?.webLink !== room?.webLink || this.lastRoomPublicationFailure !== undefined;
				this.lastRoomPublicationFailure = undefined;
				this.acknowledgedRoom = room === null ? null : { ...room };
				this.diagnose({ level: changed ? "info" : "debug",
					event: room === null ? "room_publication_cleared" : "room_publication_acknowledged",
					fields: { revision: roomRevision, queueSize: this.queuedRoomPublications.size } });
			} else {
				this.diagnose({ level: "debug", event: "room_publication_stale_generation", fields: { revision: roomRevision } });
			}
		} catch (error) {
			const errorCode = error instanceof SessionBusError ? safeSessionBusErrorCode(error.code)! : "unclassified-code";
			this.diagnose({ level: this.lastRoomPublicationFailure === errorCode ? "debug" : "warn",
				event: "room_publication_rejected", fields: { revision: roomRevision, errorCode } });
			this.lastRoomPublicationFailure = errorCode;
			if (error instanceof SessionBusError) {
				if (error.code === "invalid_room" && this.roomRevision === roomRevision) {
					this.room = this.acknowledgedRoom === null ? null : { ...this.acknowledgedRoom };
					this.roomRevision += 1;
				}
				if (error.code === "request-send-failed") {
					this.lastErrorCode = "room-update-send-failed";
					this.closeCurrentSocket();
				}
				if (error.code === "request-timeout") {
					this.closeCurrentSocket();
				}
			}
			throw error;
		}
	}

	private replayRoom(): void {
		const room = this.room;
		if (room === null) {
			return;
		}
		void this.queueRoomPublication(room, this.roomRevision).catch((error: unknown) => {
			this.lastErrorCode = error instanceof SessionBusError ? error.code : "room-update-failed";
		});
		this.flushQueuedRoomPublications();
	}

	private queueRoomPublication(room: SessionRoom | null, revision: number): Promise<void> {
		const deferred = Promise.withResolvers<void>();
		let queued!: QueuedRoomPublication<TTimer>;
		const timeout = this.timers.setTimeout(() => {
			if (!this.queuedRoomPublications.has(queued)) return;
			this.queuedRoomPublications.delete(queued);
			this.diagnose({ level: "debug", event: "room_publication_rejected",
				fields: { revision, errorCode: "request-timeout", queueSize: this.queuedRoomPublications.size } });
			deferred.reject(new SessionBusError("request-timeout"));
			// A latest desired update must not silently vanish behind a slow ACK.
			// Releasing this connection clears its broker-owned room; reconnect then
			// replays the desired room (or keeps it clear), without extending its lease.
			if (this.roomRevision === revision && this.registered) this.closeCurrentSocket();
		}, REQUEST_TIMEOUT_MS);
		queued = {
			room,
			revision,
			resolve: () => deferred.resolve(undefined),
			reject: (error) => deferred.reject(error),
			timeout,
		};
		this.queuedRoomPublications.add(queued);
		this.diagnose({ level: "debug", event: "room_publication_queued",
			fields: { revision, clear: room === null, queueSize: this.queuedRoomPublications.size } });
		return deferred.promise;
	}
	private flushQueuedRoomPublications(): void {
		if (!this.registered || this.roomPublicationInFlight) return;
		const queued = this.queuedRoomPublications.values().next().value;
		if (queued === undefined) return;
		this.queuedRoomPublications.delete(queued);
		this.timers.clearTimer(queued.timeout);
		this.roomPublicationInFlight = true;
		void this.publishRoom(queued.room, queued.revision).then(queued.resolve, queued.reject).finally(() => {
			this.roomPublicationInFlight = false;
			this.flushQueuedRoomPublications();
		});
	}


	private publishInputState(): void {
		if (!this.registered) return;
		try {
			this.sendFrame({ type: "input_state", needsInput: this.needsInput });
		} catch {
			this.lastErrorCode = "input-state-send-failed";
			this.closeCurrentSocket();
		}
	}

	private publishAutomaticCollabDiagnostic(): void {
		if (!this.registered || this.automaticCollabDiagnostic === undefined) return;
		try {
			this.sendFrame({ type: "collab_status", status: this.automaticCollabDiagnostic });
		} catch {
			this.lastErrorCode = "collab-status-send-failed";
			this.closeCurrentSocket();
		}
	}

	private flushTerminalNotifications(): void {
		if (!this.registered) return;
		for (const [notificationId, notification] of this.terminalNotifications) {
			if (notification.sending || notification.capacityRejected) continue;
			notification.sending = true;
			void this.publishTerminalNotification(notificationId, notification);
		}
	}

	private async publishTerminalNotification(
		notificationId: string,
		notification: PendingTerminalNotification,
	): Promise<void> {
		const generation = this.cancellationGeneration;
		const requestId = crypto.randomUUID();
		const frame: Extract<ClientFrame, { type: "terminal_notification" }> = {
			type: "terminal_notification",
			requestId,
			notificationId,
			kind: notification.kind,
			...(notification.context === undefined ? {} : { context: notification.context }),
		};
		try {
			await this.request(
				requestId,
				frame,
				"notification_accepted",
			);
			if (generation === this.cancellationGeneration && this.terminalNotifications.get(notificationId) === notification) {
				this.terminalNotifications.delete(notificationId);
			}
		} catch (error) {
			if (generation !== this.cancellationGeneration || this.terminalNotifications.get(notificationId) !== notification) return;
			if (error instanceof InvalidTerminalNotificationError) {
				// An authoritative rejection cannot be recovered by replaying this payload.
				// Keep valid durable cards queued; the error remains observable in status.
				this.terminalNotifications.delete(notificationId);
				return;
			}
			notification.sending = false;
			if (error instanceof SessionBusError && error.code === NOTIFICATION_CAPACITY_ERROR_CODE) {
				notification.capacityRejected = true;
				this.notifyStatusChange();
				return;
			}
			if (!this.stopped) this.closeCurrentSocket();
		}
	}

	private publishActiveRegistrationState(): void {
		if (!this.registered) return;
		this.publishAutomaticCollabDiagnostic();
		const hasQueuedRoomPublications = this.queuedRoomPublications.size > 0;
		this.flushQueuedRoomPublications();
		if (!hasQueuedRoomPublications) {
			this.replayRoom();
		}
		this.publishInputState();
		this.flushTerminalNotifications();
	}

	private requireActiveCoordinator(): void {
		if (!this.activeCoordinator) throw new SessionBusError("active-coordinator-required");
	}

  public async inspect(to: string, operation: InspectOperation, signal?: AbortSignal): Promise<InspectResult> {
    this.requireActiveCoordinator();
    if (operation.kind === "prepare_automatic_answer") throw new SessionBusError("unsupported_host");
    if (signal?.aborted) throw new SessionBusError("cancelled");
    const requestId = crypto.randomUUID();
    const cancel = () => {
      try { this.sendFrame({ type: "session_inspect_cancel", requestId }); } catch { /* Disconnection cancels at the broker. */ }
      this.rejectPending(requestId, "cancelled");
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return (await this.request(requestId, { type: "session_inspect", requestId, to, operation },
        "session_inspect_response", operation.kind === "question" ? 125_000 : 15_000)).result;
    } finally { signal?.removeEventListener("abort", cancel); }
  }

	private request<TType extends CorrelatedServerFrame["type"]>(
		requestId: string,
		frame: ClientFrame,
		expectedType: TType,
    timeoutMs = REQUEST_TIMEOUT_MS,
	): Promise<Extract<CorrelatedServerFrame, { type: TType }>> {
		if (!this.registered) throw new SessionBusError("not-registered");
		if (this.pending.size >= MAX_PENDING_REQUESTS) throw new SessionBusError("too-many-pending-requests");

		return new Promise((resolve, reject) => {
			const generation = this.cancellationGeneration;
			const timeout = this.timers.setTimeout(() => {
				if (generation !== this.cancellationGeneration) return;
				const pending = this.pending.get(requestId);
				if (pending === undefined) return;
				this.pending.delete(requestId);
        if (frame.type === "session_inspect") {
          try { this.sendFrame({ type: "session_inspect_cancel", requestId }); } catch { /* Already disconnected. */ }
        }
				reject(new SessionBusError("request-timeout"));
			}, timeoutMs);
			const pending: PendingRequest<TTimer> = {
				expectedType,
				expectedNotificationId: frame.type === "terminal_notification" ? frame.notificationId : undefined,
				invalidTerminalNotification: false,
				resolve: response => resolve(response as Extract<CorrelatedServerFrame, { type: TType }>),
				reject,
				timeout,
			};
			this.pending.set(requestId, pending);
			try {
				const encodedFrame = JSON.stringify(frame);
				if (frame.type === "terminal_notification") {
					// Validate the exact bytes sent: JSON omits undefined object fields
					// and may otherwise differ from the caller's in-memory snapshot.
					pending.invalidTerminalNotification = !terminalNotificationFrameSchema.safeParse(JSON.parse(encodedFrame)).success;
				}
				this.sendFrame(frame, encodedFrame);
			} catch {
				this.timers.clearTimer(timeout);
				this.pending.delete(requestId);
				reject(new SessionBusError("request-send-failed"));
			}
		});
	}

	private resolvePending(frame: CorrelatedServerFrame): void {
		const pending = this.pending.get(frame.requestId);
		if (pending === undefined || pending.expectedType !== frame.type) return;
		if (frame.type === "notification_accepted" && pending.expectedNotificationId !== frame.notificationId) return;
		this.pending.delete(frame.requestId);
		this.timers.clearTimer(pending.timeout);
		pending.resolve(frame);
	}

	private rejectPending(requestId: string, code: string): void {
		const pending = this.pending.get(requestId);
		if (pending === undefined) return;
		this.pending.delete(requestId);
		this.timers.clearTimer(pending.timeout);
		pending.reject(code === "invalid_frame" && pending.invalidTerminalNotification
			? new InvalidTerminalNotificationError()
			: new SessionBusError(code));
	}

	private rejectAllPending(code: string): void {
		for (const [requestId, pending] of this.pending) {
			this.pending.delete(requestId);
			this.timers.clearTimer(pending.timeout);
			pending.reject(new SessionBusError(code));
		}
	}

	private rejectQueuedRoomPublications(code: string): void {
		if (this.queuedRoomPublications.size > 0) this.diagnose({ level: "debug", event: "room_publication_rejected",
			fields: { errorCode: safeSessionBusErrorCode(code)!, queueSize: this.queuedRoomPublications.size } });
		for (const queued of this.queuedRoomPublications) {
			this.queuedRoomPublications.delete(queued);
			this.timers.clearTimer(queued.timeout);
			queued.reject(new SessionBusError(code));
		}
	}

	private sendFrame(frame: ClientFrame, encodedFrame?: string): void {
		const socket = this.socket;
		if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw new SessionBusError("socket-not-open");
		socket.send(encodedFrame ?? JSON.stringify(frame));
	}

  public sendVoiceEvent(event: VoiceHostEvent): void {
    if (!this.registered) throw new SessionBusError("not-registered");
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new SessionBusError("socket-not-open");
    socket.send(JSON.stringify(event));
  }

  private cancelPendingCorrections(): void {
    for (const requestId of [...this.pendingCorrections]) this.onCorrectionCancel?.(requestId);
    this.pendingCorrections.clear();
  }

	private closeCurrentSocket(): void {
    this.cancelPendingCorrections();
		const socket = this.socket;
		if (socket === undefined || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) return;
		try {
			socket.close(1011, "session bus reconnect");
		} catch {
			// The close event will either arrive or the socket is already terminal.
		}
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer !== undefined) return;
		const exponent = Math.min(this.reconnectAttempt, RECONNECT_MAX_EXPONENT);
		const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** exponent, RECONNECT_MAX_DELAY_MS);
		this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, RECONNECT_MAX_EXPONENT);
		this.diagnose({ level: "debug", event: "session_bus_reconnect_scheduled",
			fields: { reconnectAttempt: this.reconnectAttempt, retryDelayMs: delay } });
		const generation = this.cancellationGeneration;
		this.reconnectTimer = this.timers.setTimeout(() => {
			if (generation !== this.cancellationGeneration) return;
			this.reconnectTimer = undefined;
			this.connect();
		}, delay);
	}

	private clearReconnectTimer(): void {
		if (this.reconnectTimer === undefined) return;
		this.timers.clearTimer(this.reconnectTimer);
		this.reconnectTimer = undefined;
	}
}
