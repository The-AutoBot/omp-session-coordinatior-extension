import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { NativeVoiceBinding, VoiceHostCommand, VoiceHostEvent } from "../shared/protocol";
import { sameManagedBinding } from "../shared/managed-history";

interface HostBinding {
  voiceId: string;
  bindingGeneration: string;
  roomDigest: string;
  authority?: NativeVoiceBinding;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  delegationId?: string;
  delegationGeneration: number;
  pendingText?: string;
  observed: boolean;
  finalText?: string;
}
export interface NativeVoiceMessage {
  role: string;
  customType?: string;
  details?: unknown;
  content?: unknown;
  stopReason?: string;
}
export interface NativeVoiceAgentEnd {
  willContinue?: boolean;
  messages?: unknown[];
}

export interface NativeHostVoiceOptions {
  pi: ExtensionAPI;
  identity(): { pcId: string; sessionId: string; roomLink: string | null } | null;
  publish(event: VoiceHostEvent): void;
  verifyManaged?(claim: NativeVoiceBinding): Promise<boolean>;
  isManagedCurrent?(claim: NativeVoiceBinding): boolean;
}
const MAX_RESULT_BYTES = 32_768;

/** Private host command handler; events are accepted only from the authenticated local bus connection. */
export class NativeHostVoice {
  private binding: HostBinding | undefined;
  private readonly options: NativeHostVoiceOptions;
  private revision = 0;

  constructor(options: NativeHostVoiceOptions) { this.options = options; }

  private current(): HostBinding | undefined {
    const binding = this.binding;
    const identity = this.options.identity();
    const validAuthority = binding?.authority
      ? identity?.pcId === binding.authority.pcId && identity.sessionId === binding.authority.sessionId &&
        this.options.isManagedCurrent?.(binding.authority) === true
      : !!identity?.roomLink && createHash("sha256").update(identity.roomLink).digest("hex") === binding?.roomDigest;
    if (!binding || !identity || !validAuthority || binding.deadline <= Date.now()) {
      if (binding) this.close("room_changed");
      return undefined;
    }
    return binding;
  }

  private publish(binding: HostBinding, event: VoiceHostEvent["event"], extra: Partial<VoiceHostEvent> = {}): void {
    this.options.publish({ type: "voice_event", voiceId: binding.voiceId,
      bindingGeneration: binding.bindingGeneration, event,
      ...(event === "bound" && binding.authority?.managed
        ? { authorizationDigest: createHash("sha256").update(binding.authority.managed.token).digest("hex") } : {}),
      ...extra });
  }

  handle(command: VoiceHostCommand): void | Promise<void> {
    if ((command.type === "voice_bind" && command.managed) ||
        (this.binding?.authority && command.type !== "voice_close")) return this.handleManaged(command);
    this.handleAuthorized(command);
  }

  private async handleManaged(command: VoiceHostCommand): Promise<void> {
    const previous = this.binding;
    const revision = this.revision;
    let claim: NativeVoiceBinding;
    if (command.type === "voice_bind") claim = command;
    else {
      if (!previous?.authority || command.voiceId !== previous.voiceId || command.bindingGeneration !== previous.bindingGeneration) return;
      claim = previous.authority;
      if (command.type === "voice_renew") {
        const managed = command.managed;
        const current = claim.managed!;
        if (!managed || managed.token === current.token || managed.deviceId !== current.deviceId || managed.principal !== current.principal ||
            !sameManagedBinding(managed.binding, current.binding)) { this.close("room_changed"); return; }
        claim = { ...claim, managed, deadline: command.deadline };
      }
    }
    try {
      if (!claim.managed || await this.options.verifyManaged?.(claim) !== true ||
          revision !== this.revision || this.binding !== previous) {
        if (this.binding === previous && previous) this.close("room_changed");
        return;
      }
      if (previous && command.type === "voice_renew") previous.authority = claim;
      this.handleAuthorized(command);
      if (command.type === "voice_renew" && previous && this.binding === previous && previous.authority === claim) this.publish(previous, "bound");
    } catch { if (this.binding === previous && previous) this.close("room_changed"); }
  }

  private async withManagedAuthority<T>(effect: () => T): Promise<T | undefined> {
    const binding = this.binding;
    if (!binding?.authority) return;
    try {
      if (await this.options.verifyManaged?.(binding.authority) !== true || this.binding !== binding) {
        if (this.binding === binding) this.close("room_changed");
        return;
      }
      return effect();
    } catch { if (this.binding === binding) this.close("room_changed"); }
  }

  private handleAuthorized(command: VoiceHostCommand): void {
    const identity = this.options.identity();
    const managed = command.type === "voice_bind" ? command.managed : this.binding?.authority?.managed;
    if (!identity || (!managed && !identity.roomLink)) return;
    if (command.type === "voice_bind") {
      if (this.binding) this.close("closed");
      if (command.pcId !== identity.pcId || command.sessionId !== identity.sessionId ||
          command.deadline <= Date.now() || command.deadline > Date.now() + 45_000 ||
          (!managed && createHash("sha256").update(identity.roomLink!).digest("hex") !== command.roomDigest)) return;
      const binding: HostBinding = { voiceId: command.voiceId, bindingGeneration: command.bindingGeneration,
        roomDigest: command.roomDigest, deadline: command.deadline, delegationGeneration: 0,
        observed: false, timer: setTimeout(() => this.close("expired"), command.deadline - Date.now()) };
      if (command.managed) binding.authority = command;
      this.binding = binding;
      this.publish(binding, "bound");
      return;
    }
    const binding = this.current();
    if (!binding || binding.voiceId !== command.voiceId || binding.bindingGeneration !== command.bindingGeneration) return;
    if (command.type === "voice_close") { this.close("closed"); return; }
    if (command.type === "voice_renew") {
      if (command.deadline <= Date.now() || command.deadline > Date.now() + 45_000) { this.close("expired"); return; }
      clearTimeout(binding.timer);
      binding.deadline = command.deadline;
      binding.timer = setTimeout(() => this.close("expired"), command.deadline - Date.now());
      return;
    }
    if (command.delegationGeneration !== binding.delegationGeneration + 1) return;
    binding.delegationGeneration = command.delegationGeneration;
    binding.delegationId = command.delegationId;
    binding.pendingText = command.text;
    binding.observed = false;
    delete binding.finalText;
    try {
      this.options.pi.sendMessage({ customType: "live-delegation", content: command.text,
        display: true, attribution: "agent",
        details: { voiceId: binding.voiceId, bindingGeneration: binding.bindingGeneration,
          delegationGeneration: binding.delegationGeneration } }, { triggerTurn: true });
    } catch { this.close("delivery_failed"); }
  }

  /** A custom message is not confirmed until OMP actually includes it in its agent run. */
  messageStart(message: NativeVoiceMessage): void | Promise<void> {
    if (this.binding?.authority) return this.withManagedAuthority(() => this.applyMessageStart(message));
    this.applyMessageStart(message);
  }
  private applyMessageStart(message: NativeVoiceMessage): void {
    const binding = this.current();
    if (!binding || !binding.delegationId) return;
    if (message.role === "custom" && message.customType === "live-delegation" &&
        typeof message.details === "object" && message.details !== null &&
        "voiceId" in message.details && message.details.voiceId === binding.voiceId &&
        "bindingGeneration" in message.details && message.details.bindingGeneration === binding.bindingGeneration &&
        "delegationGeneration" in message.details && message.details.delegationGeneration === binding.delegationGeneration &&
        message.content === binding.pendingText) {
      delete binding.pendingText;
      binding.observed = true;
      this.publish(binding, "observed", { delegationId: binding.delegationId,
        delegationGeneration: binding.delegationGeneration });
    } else if (message.role === "user" || message.role === "custom") {
      // A later foreign input invalidates answer ownership; work may continue but cannot be spoken as this delegation.
      this.close("foreign_turn");
    }
  }

  messageEnd(message: NativeVoiceMessage): void | Promise<void> {
    if (this.binding?.authority) return this.withManagedAuthority(() => this.applyMessageEnd(message));
    this.applyMessageEnd(message);
  }
  private applyMessageEnd(message: NativeVoiceMessage): void {
    const binding = this.current();
    if (!binding?.observed || message.role !== "assistant" || !Array.isArray(message.content)) return;
    if (message.stopReason === "aborted" || message.stopReason === "error") { this.close("foreign_turn"); return; }
    const text = message.content.filter((part): part is { type: "text"; text: string } =>
      typeof part === "object" && part !== null && "type" in part && part.type === "text" &&
      "text" in part && typeof part.text === "string").map(part => part.text).join("").trim();
    if (!text) return;
    if (Buffer.byteLength(text) > MAX_RESULT_BYTES) { this.close("delivery_failed"); return; }
    if (message.stopReason === "toolUse") {
      this.publish(binding, "commentary", { delegationId: binding.delegationId,
        delegationGeneration: binding.delegationGeneration, text });
    } else if (message.stopReason === "stop") binding.finalText = text;
  }

  agentEnd(event: NativeVoiceAgentEnd): void | Promise<void> {
    if (this.binding?.authority) return this.withManagedAuthority(() => this.applyAgentEnd(event));
    this.applyAgentEnd(event);
  }
  private applyAgentEnd(event: NativeVoiceAgentEnd): void {
    const binding = this.current();
    if (!binding?.observed || event.willContinue) return;
    if (binding.finalText && binding.delegationId) {
      this.publish(binding, "final", { delegationId: binding.delegationId,
        delegationGeneration: binding.delegationGeneration, text: binding.finalText });
      delete binding.delegationId;
      delete binding.finalText;
      binding.observed = false;
    } else this.close("foreign_turn");
  }

  /** OMP has no public steer-removal API: discard revoked queued delegations at the
   * last extension-visible boundary before any provider request sees their text. */
  filterContext<T extends { role: string; customType?: string; details?: unknown }>(messages: T[]): T[] | Promise<T[]> {
    if (this.binding?.authority) return this.withManagedAuthority(() => this.applyFilterContext(messages)).then(result => result ?? this.applyFilterContext(messages, false));
    return this.applyFilterContext(messages);
  }
  private applyFilterContext<T extends { role: string; customType?: string; details?: unknown }>(messages: T[], allowActive = true): T[] {
    const active = allowActive ? this.current() : undefined;
    return messages.filter(message => {
      if (message.role !== "custom" || message.customType !== "live-delegation" ||
          typeof message.details !== "object" || message.details === null ||
          !("voiceId" in message.details) || !("bindingGeneration" in message.details) ||
          !("delegationGeneration" in message.details)) return true;
      return active !== undefined && active.voiceId === message.details.voiceId &&
        active.bindingGeneration === message.details.bindingGeneration &&
        active.delegationGeneration === message.details.delegationGeneration;
    });
  }

  close(code: "closed" | "expired" | "room_changed" | "foreign_turn" | "delivery_failed"): void {
    this.revision++;
    const binding = this.binding;
    if (!binding) return;
    this.binding = undefined;
    clearTimeout(binding.timer);
    this.publish(binding, code === "closed" ? "closed" : "unavailable", { code });
  }
}
