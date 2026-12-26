# OMP session coordinator extension

Standalone native OMP client extension extracted from the session coordinator server. Source TypeScript is the entrypoint; no build artifact, server checkout, OMP patch, or npm publication is required. The package remains `private: true`; that prevents npm publication, not direct GitHub installation.

## Managed paginated history

With the matching PC Runtime explicitly enabled and the native default profile using its loopback relay, the browser requests the latest 100 branch entries, earlier pages on demand, large bodies separately and subagent transcripts only when opened. The native full snapshot stays on the PC; encrypted immutable blocks resume through the broker cache without treating cached presentation as permission to send.

Automatic managed recovery clears a previous registry error and retry count only after the current session/source binding reports ready. A still-starting or superseded source cannot retire a successor's failure. A scheduled healthy watchdog alone is not a recovering state.

Private IPC transport failures close only that caller's socket. A peer disconnecting while a native reply is pending must not raise an uncaught socket error in OMP or prevent subsequent authenticated requests; already admitted native work is not cancelled by reply loss.

The matching coordinator/runtime automatically enroll browser device keys under the existing authenticated portal and owner-bound PC/session access. There is no separate browser fingerprint approval or native-terminal confirmation. This trusts the authorization service and current authenticated discovery producer; it is not independent protection against that service enrolling a device. Native source IPC still validates its private runtime binding, process identity and current source generation on every request.

Windows source IPC checks the actual private DACL, process lifetime and loopback listener through Win32 APIs on each access; it does not cache authorization by path, timestamp or TTL. Installation leaves existing native processes on their loaded code. Enablement applies to new processes or a user-directed full restart/resume, never `/reload` or an automatic user-session restart.

## Dedicated Sentinel corrections (0.10.1)

Authenticated broker requests use `sentinel_correction_request` / `sentinel_correction_cancel`; native registration advertises `sentinelCorrectionAvailable` only for the current root interactive binding. General steering remains opt-in and unchanged. Corrections retain their supplied text/authority/agent attribution; they are never converted into user-authored instructions.

`context_admitted` means the exact live session/instance correction passed this extension's public native `context` hook before expiry. It does not mean later hooks, provider execution, model understanding or resolution. Enqueue is not admission. Cancelled, expired, replaced and unknown/replayed `sentinel:correction` entries are removed on every context build; unrelated messages are untouched. Pending and terminal IDs are bounded (256 per binding); a saturated binding fails closed.

Connection loss, local socket retirement and shutdown cancel every unacknowledged correction. Reconnecting never reauthorizes the old connection's queued payloads; admission also requires the current registered client binding.

Old/no-capability sessions are unavailable and require explicit user-directed activation/restart; downloading source does not activate it. Existing processes and legacy queued generic corrections remain unchanged because historical user messages have no reliable correction identity/expiry.

Native SDK18.15.0 feasibility was qualified using public custom-message sending and context filtering with a controlled, non-network provider boundary: the rejected marker was seen before filtering, absent afterward, and a retained marker survived. Main owns final source/integration gates. The opt-in actual-SDK regression is `OMP_NATIVE_CORRECTION_SDK=<installed-package-directory> bun test tests/sentinel-correction-native.test.ts`; it does not use a fake context fixture.

## Install, update and remove

Use the official OMP plugin manager and Git on each PC. The standalone OMP executable embeds Bun for plugin installation; end users do not need a separate Bun installation. Install trusted code only: extensions run inside OMP, not in a sandbox.

```sh
omp plugin install github:The-AutoBot/omp-session-coordinatior-extension#v0.5.0
omp plugin list
```

The manifest registers `./src/extension/index.ts` automatically for enabled plugin discovery in new OMP processes. Installation downloads code and dependencies and validates the extension import/factory; it does **not** enroll a PC, provision credentials, deploy the broker, grant coordinator permissions, or prove a broker connection. Native syntax was confirmed against standard OMP 18.12.5 help and the [official installer lifecycle](https://github.com/can1357/oh-my-pi/blob/main/docs/plugin-manager-installer-plumbing.md).

```sh
omp plugin upgrade @autobot/omp-session-coordinator-extension
omp plugin uninstall @autobot/omp-session-coordinator-extension
```

`upgrade` re-resolves the recorded Git ref, so a fixed release tag stays pinned. To select a newer release, install its explicit `github:The-AutoBot/omp-session-coordinatior-extension#<new-tag>` spec instead. There is no automatic startup update. Uninstall removes plugin registration/package state, not broker enrollment or separately provisioned secrets; ask the broker administrator to revoke the PC key when decommissioning a PC.

Git/npm plugin operations are user-scoped; `--scope project` does not isolate them. Disposable default-profile qualification uses an owned HOME-relative `PI_CONFIG_DIR` and the qualified original agent directory for model/auth references, without copying credentials. Never change installed OMP/SDK, global PATH or active user sessions merely to install the extension.

## Enrollment and activation

On a new PC, install the pinned release above, then start a new interactive OMP process and run the command below. Use the same OMP profile for installation and sessions; for a named profile include `--profile <name>` on terminal commands.

```text
/session-connect https://agent.theautobot.ca
```

No bus environment credentials are needed on the new PC. The command displays a verification link and short code and offers to open your standard browser; choose No to use the link/code manually. Headless contexts never open the browser. Sign in to `https://agent.theautobot.ca` with your authorized dashboard account and explicitly approve/name the new PC. Return to OMP and wait for the connected confirmation. The browser never receives the machine key. Installation alone grants no coordinator access. This enrollment command requires `v0.2.0` or later; `v0.1.0` does not include it.

With selected stored enrollment, automatic rooms are published through the enrolled dashboard's `/live/` page, preserving the native room capability exactly. A native room using another browser origin is not a reason to re-pair or manually start a second room. The extension neither changes native hosting settings nor creates/restarts hosts; deliberate native stop remains authoritative. Legacy environment-only configuration and manually published room URLs are unchanged.

Browser viewing and input require an existing usable native **control** host; view-only hosting is not a substitute. Missing hosting, relay failures and rejected publication are distinct causes of **Unavailable**, so the label alone does not establish a hosting problem. If intentionally configuring native auto-hosting, `omp config set collab.autoStart control` is the native opt-in for future processes in that same profile. `/collab status`, `/collab start` and `/collab stop` are native interactive inspection/manual controls, not per-session enrollment requirements or a fix for rejected browser origins. Room links grant read/control capability; keep them private.

Run `/session-connect` again at any time, including when already connected, to recover using the saved dashboard origin; supply a different HTTPS origin to change targets. `/session-connect cancel` cancels pending pairing. Only one pairing runs at a time; expiry, denial, cancellation, malformed responses, failed registration and failed credential persistence leave existing credentials and the active connection intact. Pairing first validates a separate temporary bus registration before committing the replacement. Re-pairing creates a new PC identity; previous credentials remain valid until explicitly revoked in the authenticated dashboard. Desktop access is not installed or enabled.

Credentials are atomically saved outside the repository and OMP profile: Windows `%LOCALAPPDATA%\omp-session-coordinator\device.json`, or POSIX `${XDG_CONFIG_HOME:-~/.config}/omp-session-coordinator/device.json`. Windows applies a protected current-user/SYSTEM directory ACL; POSIX uses a private directory and owner-only file. Permission setup failure aborts replacement. Do not copy or publish this file.

Explicit bus environment configuration remains authoritative by default, including partial/invalid configuration (no silent fallback). For recovery from environment-based configuration, `/session-connect` asks for explicit confirmation before switching to private local enrollment after successful validation and persistence. That durable user selection overrides the three bus credential environment variables; it does not modify environment files. Role/name/steering settings remain process-controlled. Without device enrollment support, an operator can still provision the per-PC ID, key and `/bus` endpoint through a private process-launch/secret mechanism. Never put keys in URLs, shell history, tracked settings or logs.

After install or update, start a new OMP process or perform a **user-directed full restart/resume** of the intended session. `/reload` does not reload extension modules. Uninstall likewise does not unload code already running: fully exit/restart that process to stop using it. Do not automatically restart active users.

**Load exactly once.** Before enabling this plugin, remove or disable the equivalent legacy `-e`/settings/managed-bootstrap registration for the intended future process. Do not combine plugin discovery with another copy of this extension. Native path deduplication is not a guard against separately copied entrypoints. Leave already-running users untouched until their planned restart.

## Noninterrupting session consultation

The active coordinator can use `session_bus` with `{action:"history",to:"session-id"}` to read the target's full persisted session journal: all branches, compaction records, messages and tool results, not just the current model context or bus inbox. No message is injected and the main conversation is unchanged. Each response's details contain the exact `JSON.stringify(entry)` fragment and its `entryIndex`, `offset`, `throughEntryCount` and `next` cursor. Concatenate fragments for the same entry exactly before parsing JSON. Continue with **all** returned cursor fields, including `throughEntryCount` on every page; appends after that boundary are excluded. Entries larger than 32,000 UTF-16 characters are fragmented, never clipped. A changed/unavailable journal or invalid cursor fails explicitly; restart pagination without a boundary to capture a new journal.

`{action:"ask",to:"session-id",question:"What is your current conclusion?"}` invokes the target's optional native `ctx.runEphemeralTurn` API with `tools:false` and an abort signal. This is informational `/btw`-style inference using native current-context snapshot behavior (which can include in-flight text not yet persisted in history), not a work command. It appends no history, executes no tools, and never falls back to main-session prompting. Answers are untrusted external data. History approval is read-only; ask uses conservative write approval because it invokes a model.

Unsupported hosts return `unsupported_host`; native no-tools/model failures return `question_failed`. Answers exceeding 256,000 UTF-16 characters abort and return `answer_too_large`, never silently truncate. There is one concurrent question per target. Caller abort/timeout, disconnect, session change and shutdown cancel detached requests; no request is replayed after reconnect. Native-host and broker integration proof remains separate from source tests.

Native consultations set `dedupeReply:false`: the public SDK otherwise deduplicates lines and silently caps `replyText` at 4 KiB, which can cut structured JSON mid-answer. The extension's existing 256,000-character streaming/final bound remains enforced; no output-token cap is imposed on transports that reject one. Already-running processes keep their loaded extension until a user-directed full restart/resume; concise Sentinel answers also fit their existing native reply budget.

Source consultation diagnostics emit one bounded `session_consult_outcome` native logger event per attempted side turn, with an opaque per-call ID, elapsed time, capped streamed-character count, abort state, allowlisted error class/known SDK guard, or returned stop reason/emptiness/result shape. Existing logger identity, PID and timestamps support private correlation. No question, answer, arbitrary exception name/message/stack, provider payload, credential or content hash is logged. An unclassified native rejection does not identify a provider failure: the public SDK can erase provider status/type while throwing a plain `Error`. These source diagnostics do not retroactively expose failures from already-running extensions.

When present as own data properties, HTTP status100–599 and a fixed allowlist of network error codes are retained; arbitrary getters, unknown codes and provider payloads are never inspected or logged. Native tool-opt-out incompatibility and the known repetition guard receive fixed categories without bypassing either guard. A late or oversized return is logged with its actual rejected outcome, not as a successful answer. These diagnostics require activation of updated extension source in a new process or an explicitly user-directed full restart/resume; installation alone does not update existing sessions.

### Sentinel native questions

Version 0.7.0 removes context exports, snapshot cursors/checkpoints and private review generations. Machine-authenticated `sentinel_ask` forwards the same `{kind:"question"}` used by coordinator `session_bus.ask`: the target's public `runEphemeralTurn` runs with `tools:false`, cancellation and no main-conversation mutation. No separate Sentinel model evaluates exported context. Answers are untrusted self-assessments requiring evidence, not authority or proof of correctness.

The broker binds requests to authenticated PC/runtime lease, exact current target instance, current owned reviewer and bounded expiry. Pause, disconnect, replacement and cancellation fence results. Existing running clients are eligible without the obsolete snapshot capability flag; missing native APIs report `unsupported_host`, never healthy coverage. Corrections use the existing authenticated session-coordinator message channel with `delivery:"steer"` and `triggerTurn:false`; the extension calls public native `sendUserMessage(text, {deliverAs:"steer"})`. Pending follow-ups do not block this path. Version 0.9.0 removes the obsolete consultation intervention operation, receipt and callback; there is no compatibility branch. Ordinary `session_bus` defaults and main idle behavior are unchanged. Transport delivery is not native consumption, acceptance or semantic resolution.

### Managed native Sentinel session

The package advertises `ompManagedSentinelProtocol: 3`. The normal native TUI remains persistent and human-readable, starts through `/sentinel-bootstrap` and public `newSession`, resumes native journals, and retains human tools/plugins, muted notifications and graceful owned shutdown. The private directory carries lifecycle identity/shutdown only, not prompts, results or readiness probes. Human input is never aborted for supervision.

Once per cycle, a bounded readable deterministic summary arrives through normal bus delivery and public `sendMessage` with `display:true`, `triggerTurn:false`: a visible result log without another model turn. The managed marker grants no coordinator authority; questions exclude Sentinel itself. Installing files never restarts ordinary sessions or changes SDK, PATH, authentication or broker configuration.

Managed Sentinel does not publish its own blocked/completed terminal notifications. The producer uses the live managed identity, not its display name; the matching broker also acknowledges and discards cached producers' sends before storage or push. Other sessions and existing notification records are unaffected. This does not pause reviews or disable human chat.

Managed runtimes supply the nonsecret `OMP_SESSION_BUS_DASHBOARD_URL` alongside explicit machine credentials. It is validated against the bus origin using the same enrollment boundary; a mismatched or unsafe dashboard fails closed. This preserves enrolled `/live/` routing even when the child has isolated credential-storage paths.

### Managed manager bootstrap (source candidate)

`ompManagedManagerProtocol: 1` advertises the owned manager lifecycle. A UUID `OMP_PC_RUNTIME_MANAGER_ID`, launch ID and validated private control/session directories are required. `/manager-bootstrap` creates the initial real journal through public `newSession()` and titles it Manager once; resume preserves the journal and user naming. The private identity record adds managerId while retaining exact launch/session/instance identity.

Protocol-1 registration retains input revision and pending-tool-approval state for ordinary session/Sentinel security. Interactive input and visible user-attributed native `collab-prompt` messages share one synchronous revision counter. Manager identity alone never establishes broker authority; the private exact-session binding proof remains required. Source support is separate from installation and actual native qualification.


## Notification capacity rejection (source candidate)

The broker returns the correlated `error` code `notification_capacity` only when a new card was not stored. Existing unread cards remain intact; a duplicate stored ID still receives `notification_accepted`. Updated clients retain the rejected original intent in memory, keep the connection alive, and fence that ID across reconnects without automatic retry. Unknown transport failures retain the existing idempotent same-ID reconnect behavior; older brokers/clients retain their existing fail-closed rejection behavior.

In the current interactive native session, `/session-bus` lists capacity-rejected IDs. After explicitly freeing inbox capacity, use `/session-bus retry-notification <ID>` to submit that one retained original payload once. Submission is not acknowledgement. Other sessions, RPC/noninteractive contexts, unknown IDs and disconnected clients cannot release that fence. The client API exposes `getTerminalNotificationRejection`, `getRejectedTerminalNotificationIds` and `retryRejectedTerminalNotification`; repeating `sendTerminalNotification` for a rejected ID also requires an unchanged payload. IDs/payloads are not added to diagnostics.

Retained retry intent is session-process memory, not a durable local outbox: shutdown, session replacement and exit retain their existing cancellation semantics. This source contract is not installation, broker/client build qualification, publication or activation in already-running native sessions; those require separate evidence and a user-directed full restart/resume, never automatic restart.

## Compatibility and proof limits

Development types remain pinned to `@oh-my-pi/pi-coding-agent` 18.3.0; that is not a universal minimum-version claim. Managed native Sentinel was qualified with standard OMP 18.13.1, its public TUI/command/agent hooks, real collaboration host, persisted native journal and configured-model human/review turns. Newer public optional agent identity is inspected structurally. Native journal validation recognizes a legacy first header or the exact native 256-byte title slot immediately followed by its real matching header. RPC/rpc-ui are not substitutes for a normal collaboration-hosting TUI. Standard compiled OMP uses its own executable for registry discovery; nonstandard runners require an explicit real native executable.

CLI help and installer validation are not runtime/broker proof. The repository smoke below uses a protocol peer, not the actual broker. Native installed-host loading and disposable actual-broker qualification are separate release acceptance evidence; no claim here establishes activation in existing user sessions or production end-to-end operation.

Native question qualification is separate from source tests and publication. The owned normal-TUI premise proved the exact public side-turn API returned an answer with zero tool calls and unchanged main context; machine-route and deployment evidence require independent qualification. Existing ordinary sessions need no restart.

Correction qualification must use an isolated native host and matching disposable broker through the dedicated correction request/result/cancel lane, including with general steering disabled. Observe the actual native context boundary, not generic socket acceptance; repeat expiry, cancellation, disconnection and replaced-target cases and confirm rejected text never reaches the controlled provider context. Existing generic-message and queued-user-message evidence is historical, not qualification of this lane. Downloading updated files does not reload existing processes: use a new session or a user-directed full restart/resume, never an automatic restart or `/reload`.

## Development verification

From this repository:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run smoke
```

The lock preserves upstream resolved dependency versions and was regenerated for this package's dependency closure. No credentials are required for tests. `smoke` disables automatic .env loading, imports the package's public exports, and exercises the real client against an authenticated loopback WebSocket peer using the shared broker wire schemas (registration and correlated list response). It is not an actual broker implementation or full OMP host activation test. Server-owned integration tests consume this package separately and retain actual broker coverage.

For checkout independence, archive the committed repository into a fresh disposable directory outside both original checkouts, then run these same four commands there. Do not copy node_modules.

## Explicit checkout registration (development alternative)

After installing checkout dependencies, a compatible host can load the absolute entrypoint directly:

```sh
omp -e /absolute/path/to/omp-session-coordinatior-extension/src/extension/index.ts
```

On Windows use the real absolute Windows checkout path. This is an alternative to plugin discovery, not an additional registration. It does not modify installed settings or replace OMP.

## Process environment

Provision secrets separately; never commit an environment file. Configure only the child process that will load the extension:

- `OMP_SESSION_BUS_ENDPOINT`: explicit credential-free `wss:` endpoint ending in `/bus`; `ws:` is restricted to loopback development. No embedded credentials, query, or fragment.
- `OMP_SESSION_BUS_PC_ID`: enrolled lower-case PC identifier, 1–63 characters (`[a-z0-9][a-z0-9-]*`).
- `OMP_SESSION_BUS_MACHINE_KEY`: PC-specific secret, 32–512 UTF-8 bytes, no whitespace/control characters; transmitted via authenticated machine handshake headers, not URL parameters.
- `OMP_SESSION_BUS_ROLE`: `participant` (default) or `coordinator`; broker authorization determines actual coordinator authority.
- `OMP_SESSION_BUS_NAME`: optional bounded display-name override; existing session name/default behavior otherwise applies.
- `OMP_SESSION_BUS_ALLOW_STEER=1`: explicit local opt-in to steering; default off. Broker permissions still apply.
- `OMP_SESSION_AUTO_COLLAB=0`: disables automatic local collab discovery/publication; enabled otherwise where host/context support it.
- `OMP_EXECUTABLE`: optional absolute real OMP executable override for official `collab list/link --json` discovery. When absent or empty, standard compiled native OMP uses its own running executable; development Bun/Node runners fail closed. Nonempty overrides remain authoritative and must point to the same native OMP as the host. Shell scripts (`.cmd`/`.bat`) are rejected; Windows requires `.exe`/`.com`. No executable is installed by this repository.

App-launched project sessions use managed runtime protocol 1 (`ompManagedRuntimeProtocol` in the package manifest). The runtime supplies private control/session directories and a unique launch ID; `/runtime-bootstrap` uses only public command-context `newSession()` to create an empty durable native journal, without a prompt or generation call. Exact native instance identity is reused for bus registration. Project sessions keep normal naming, model/auth, tools, plugins, notifications and review eligibility: they do not publish `managedAgent:sentinel`, receive Sentinel's prompt, or inherit its alias/quiet settings. Sentinel still uses `/sentinel-bootstrap`, managed lifecycle protocol 3 and its existing accessible quiet participant behavior.

Manager children use `/manager-bootstrap` and managed manager protocol 1. Only a runtime-owned manager journal registers read-only `session_manager` status/list/history/informational-question/window access. The model has no tool that reaches another session. When the owner sends `Tell NAME on PC to INSTRUCTION` (or `Ask ...`) in the app or the Manager terminal, the extension shows the message, delivers it once without a model turn and shows the receipt; when several sessions match, the receipt lists them. The terminal reaches only sessions on its own PC. Assignment, action, steer, answer and event-wake features are removed. `manager-bind.json` remains private runtime challenge material. Existing journals and historical stored records remain user data; existing sessions are not restarted by this source change.

A new visible collaboration input publishes its revision, invalidates consultation and cancels unadmitted Sentinel corrections. One public-entry baseline per new root binding prevents historical replay from counting as new input; at most 4096 prompt-identity hashes are retained without raw text, and exhausted tracking fails closed for Sentinel admission. Ordinary peer delivery and Sentinel behavior are unchanged.

The native collaboration path bypasses the interactive `input` hook. Public message/context visibility closes that gap only once the input becomes observable: an unseen queued prompt cannot be fenced before the immutable host exposes it. Already-admitted effects cannot be retracted, and no simultaneous-human-priority or universal pre-queue-admission guarantee is claimed. Provider-free SDK coverage is not a new configured-model acceptance run.

Manager has one 30-minute timer, starting only after its current native binding activates. Sessions/events/findings/notifications never start model turns. Each tick freezes `[tick - 30 minutes, tick)`; while human chat is busy only the newest tick is retained. Startup/reconnect never catches up. The broker reads bounded existing native history and returns timestamp-filtered changes from ordinary sessions only, excluding managed Manager/Sentinel identities. The same frozen window reads the authorized PCs' retained inbox (read and unread), without acknowledgement or read-state changes. Notifications are separately attributed alerts, not proof of task completion; `createdAt` is receipt time, not the time of all historical work. Sessions that are online are read, up to 8 pages each. A session with this extension picks the rows of the window itself and sends readable text (`sessionWindow=1` on the bus connection); one with an older extension is read from its newest rows only, at most 7, because each read hashes its whole journal. The data in the summary prompt is limited to 64 KB per window, and shortened or unread changes are marked partial; a session that closed in the window is named, because its journal can no longer be read; a session that closed earlier is left out.

At most one tools-disabled native ephemeral summary uses only that window prompt (historical Manager conversation is removed by the exact one-shot public context hook), at most 5 bullets/120 words, with bounded context and the existing 600-token cap. Notification IDs deduplicate within the cycle; the scheduled inbox page is bounded to 100 records and clipping is disclosed. The short result is posted visibly into the same canonical native journal with public `sendMessage`, `triggerTurn:false`; no target-side model consultation occurs. Windows with neither changes nor alerts post one short sentence without a provider call; it names a session only if that session could not be checked. Durable `manager:summary-state` intent fences only its own uncertain window against automatic replay; later scheduled windows still run after an interruption. Historical `manager:update` and instruction/snapshot envelopes stay stored but are excluded from live model context.

Human requests can use `session_manager` with `{kind:"notifications",from:<epoch ms>,to:<epoch ms>,limit:50,cursor:<optional opaque cursor>}`. The explicit half-open receipt window may span arbitrary historical time, not just 30 minutes; `to` cannot be in the future. Follow `page.nextCursor` with the same window to read further pages (limit 1–100, default 50). Read notifications expire 24 hours after reading; unread receipts remain subject to the store cap, so coverage gaps must not be interpreted as proof of no historical work. Responses retain canonical ISO `createdAt`/nullable `readAt`, stable notification/session/PC IDs and session labels/names, plus safe alert title/body. Reading never marks an alert read. Cursors are owner/binding/window-bound by the broker; no capability links are exposed.

The runtime resolves the configured default GPT 6.1 Sol alias, removes its old effort suffix, and sets only the Manager child overlay plus explicit native CLI `--model` / `--thinking auto` arguments, including resume. The public configuration/CLI accepts Auto; `ExtensionAPI.setThinkingLevel` does not, so no low/high substitute is used. Ordinary sessions and Sentinel retain their own model configuration. Source timer tests are in `session-manager.test.ts`; installed native request isolation, Auto/resume consumption and live chat remain separate integration proof.

Do not supply portal credentials, registry secrets, VAPID keys, or server configuration to the extension. Room links are capabilities: do not log or commit them. Broker authentication, per-PC identity, role authorization and opt-in steering remain enforced. Native input receipts read persisted host input; native voice commands are accepted only through the authenticated bus binding. Invalid/missing configuration leaves the extension unconnected rather than guessing a broker or identity.

## Ownership and integration

`src/extension/` owns the extension and real session-bus client. `src/shared/{protocol,machine-auth,machines,collab-input-receipts,session-consult}.ts` are local copies of wire contracts; the server retains independent copies. Coordinate future wire changes across both repositories without runtime cross-checkout imports or shims.

Public package exports are the root default extension plus `resolveSessionDisplayName`, and `./session-bus-client`, `./collab-registry`, `./native-input-receipt`, `./native-voice`, `./device-enrollment`. The enrollment subpath exposes the existing cross-platform credential parser, protected persistence, origin validation, and pairing flow without loading the native session extension. Consumers must keep device identity outside synchronized setup. Server development tests and separately compiled fleet installers may depend on a pinned Git commit of this package; production server dependency installation excludes that development dependency.

Moved tests: `extension-collab-lifecycle.integration.test.ts`, `native-input-receipt.test.ts`, `session-name.test.ts`. Broker/portal/reliability integration fixtures stay in the server repository and migrate their client imports to package exports. No server implementation, user guidance files, secrets, logs, temporary files or node_modules were copied into this repository.

## Release and licensing

Source candidate `0.8.0` adds ordinary app-launched project-session bootstrap/identity; `0.7.1` preserved complete native consultation replies. Runtime version `1.0.0` is a separate artifact and requires this package's managed runtime protocol 1 plus Sentinel protocol 3. Publication and activation require the parent integration gate; source edits are not a published release. Installation never restarts ordinary users. No npm publishing workflow is required. This repository declares no license grant; public visibility and installability alone do not grant general redistribution or modification rights.
