# Single-window multi-session recovery (development branch)

Status: **experimental; do not release or merge until native Windows acceptance passes**.

## Scope

The new backlog contains multiple quota-failed work conversations observed as **open Codex custom editor tabs in this VS Code window**. It does not attempt to orchestrate work in separate VS Code windows, workspaces, local/SSH extension hosts, or accounts. The existing same-host dispatch claim and Quota Primer priority registry remain shared safety measures, not a global task queue.

The extension cannot prove window ownership from `thread/list` or `cwd` alone. Consequently, additional conversations are discovered only when a matching `chatgpt.conversationEditor` tab has an `openai-codex://route/local/<threadId>` URI in `vscode.window.tabGroups`. Some official Codex sidebar-only sessions may not have such editor tabs and **will not be queued automatically** by this version. Such sessions retain the pre-existing single-target behavior, subject to the recorded target's safety conditions. Do not advertise generic sidebar-only session discovery as supported.

## State and migration

- `codexAutoResume.armed` remains the legacy active recovery record.
- `codexAutoResume.pendingQuotaCandidate` remains the legacy pending quota candidate.
- `codexAutoResume.recoveryBacklog.v1` stores up to 64 additional `ArmedResume` records, keyed by their unique `threadId`.
- Each record retains its original source turn and input-aware recovery plan (including original evidence and attachment integrity).
- Invalid/duplicate persisted entries cause a **fail-closed** error, not silent deletion or unsafe dispatch.
- Both current and backlog records are preserved on VS Code reload. A backlog entry not open in the current window remains saved but cannot be selected automatically until its editor is opened.
- If `workspaceState` is shared by two windows opened on exactly the same workspace, the state may be visible to both; **window-local open-editor evidence is required for new multi-session candidates and queue promotion**. This is not a replacement for an authoritative official window-to-thread owner API. Do not treat this as a formally proven durable per-window storage namespace.

## Dispatcher

- Existing active recovery remains authoritative until its dispatch is resolved or is safely moved to the backlog.
- An active `needs_review` target yields to a safe backlog target rather than starving other conversations.
- On definitive `no-client-found` (nothing sent), an active target yields behind other eligible open-window targets. Ambiguous delivery or an outstanding dispatch **never** yields in this manner.
- Recovery submissions remain sequential in the controller, with at least two independent available-quota reads (10 seconds apart), input fingerprint/attachment validation, and same-host durable dispatch protection for every message.
- A resumed turn must be verified before it is disarmed; an interrupted resumed turn can re-arm its exact conversation.
- UI Review offers a conversation picker for saved, open-window entries; an unresolved dispatch cannot be switched away.
- Quota Primer gives way to outstanding backlog work through the existing same-host recovery registry.

## Validation

Run `npm ci && npm test` on Linux and the targeted Windows CI suite. Test cases cover queue input validation, visible-thread discovery, same-cwd nonvisible threads, independent review gating, restart replay-state retention, no-owner yielding, cross-window no-dispatch, and legacy single-target compatibility.

Native Windows acceptance must additionally demonstrate: three real Codex conversations opened as editor tabs in one window; mixed running/rejected-input states; quota reset; FIFO advancement; second quota exhaustion; manual Review; restart with outstanding items; and no duplicate IPC sends. Test with a second VS Code window opening the same workspace, and with sidebar-only conversations, to document behavior accurately.

## Release blockers

1. Confirm actual official Codex tab `TabInputCustom` identity and URI shape in Windows Local/Remote builds.
2. Validate same-workspace multi-window isolation in a native VS Code extension host, including reloads.
3. Decide whether sidebar-only sessions require a user-explicit enrollment command or a new verified official window ownership API before calling the feature generally available.
4. Verify that all recovery commands (Status, Review, Inspect) can address the intended target without stale targeting or losing stored input.

Do not change Marketplace/Release/version packaging until these checks pass.

## Legacy v0.3.11 late answer after a quota-blocked question

A separately discovered recovery deadlock occurs when Codex has already edited files, poses a question, and the user's delayed answer is rejected by the account quota: the failed turn may contain two user messages, so the old classifier returns `multiple_unresolved_inputs`. The old Review command only accepts one replayable input and offers no selectable action.

The repair deliberately preserves the original instruction and all prior recorded work. **Only** the final ordinary-text answer can become a human-only replay candidate, and only if an individual quota-failed turn contains (a) exactly two user messages, (b) independently recorded pre-answer work, (c) a preceding agent question, (d) no unknown item types, pending question/permission RPC, explicit pending question, or post-answer activity other than neutral waiting metadata. A structured question-response envelope or unrelated third instruction is not converted to ordinary text. No automatic policy enables this replay.

The Review UI shows the single action **Replay latest saved answer only after quota recovery**, with a modal warning and exact locally previewed input; it does not offer generic Continue for this case. The action is bound to the full history fingerprint and exact message identity. A later history change removes the approval. All existing dispatch claims, quota rechecks, attachment security checks and verification remain mandatory.

This is a narrow repair, **not** permission to bypass `multiple_unresolved_inputs` generally. If the real Codex history represents a still-pending question tool or a different structure, the recovery correctly remains blocked. Inspect Recovery Input and Inspect Recovery Interactions (Read-Only) can provide the redacted structural evidence needed to design another safe variant without weakening the security rules.


## 2026-11-09: three user messages / two native structured question replies

A real user preview showed a single quota-failed turn with **three** \`userMessage\` entries: an original request, a previously answered \`request_user_input_async\`, and a second structured answer submitted just as the account quota was exhausted. The initial late-answer patch only handled two messages and rejected native reply envelopes, so its Review command still produced no actionable choice.

The repair now recognizes multiple native replies when all earlier replies are followed by agent activity, the last answer is validated as an official structured question-reply envelope, recorded work precedes the last reply, and **no work or acknowledgement after the last reply** is present. Unknown items, unmatched pending question tools, explicit pending permissions, malformed envelopes, unrelated user steering, additional unanswered questions, or changed history remain blocked.

Because official \`thread-follower-start-turn\` accepts a regular user message rather than the original \`request_user_input_async\` RPC completion, **do not send the raw native \`<send_user_message_question_reply>\` serializer as plain chat text**. Instead, explicit per-source human approval queues a new ordinary-text continuation that quotes only the final recorded question and answer, with an instruction to inspect existing work and not expand authorization. The earlier inputs, prior code changes, and complete saved evidence remain untouched. This is an **opt-in manual decision**, never enabled by \`replayStableUserOnly\`.

Review now offers **Continue using last saved question answer after quota recovery** when eligible. Otherwise, a modal explains why the multiple inputs cannot safely resume and can open read-only interaction evidence. Fingerprint checks, independent quota confirmation, host dispatch deduplication, and repeat inspection immediately before IPC delivery remain required.

Simulated Linux/Windows CI can establish classifier/controller safety but **cannot prove that this exact real Codex history matches the qualifying item sequence**. The user must verify on Windows with the experimental VSIX, and may need to provide a redacted, metadata-only Inspect Recovery Interactions trace if the actual turn is structured differently.


## 2026-11-09: Remote SSH shows Monitoring after a rejected prompt

A screenshot showed the official Codex UI warning "You've hit your usage limit. Contact your workspace owner for more access" after the user submitted a prompt in Remote SSH, while Show Status repeatedly said "Monitoring; no interrupted thread is armed." This is a **discovery** or **pre-turn persistence** problem, not an availability countdown. Without a recorded quota-failed turn, never invent an Armed target or resend an unsaved prompt.

Changes to candidate selection:
- Filter thread IDs against Codex custom-editor tabs in this window *during paginated selection*, not after choosing the newest workspace thread. A newer session from the same cwd cannot conceal an older visible interrupted session.
- Accept exact \`openai-codex://route/remote/<UUID>\` or \`/local/<UUID>\` routes for a \`chatgpt.conversationEditor\` tab. Without a tab, do not infer remote-window ownership from an unfiltered list.
- When an **exact window tab ID** exists, permit an additional read against unfiltered thread sources on the Remote host; it is still required to match an open workspace and the exact tab ID before auto-enrollment. This is not general cross-window discovery.
- Do not display a fabricated January 1970 reset time when the backend supplies none. A workspace credits depletion may require owner action; availability revalidation is mandatory.

New command: **Codex Auto Resume: Diagnose Monitoring (Read-Only)**. It samples both \`sourceKinds=["vscode"]\` and unfiltered thread listings, verifies limited latest-turn structural statuses, and reports redacted workspace/tab match counts and the account quota classification. It does not show raw input, full thread IDs or workspace paths, and it never changes recovery state, sends a continuation, or approves input.

Native acceptance:
1. Install the test VSIX in the **same SSH extension host** where Codex executes, then reload that VS Code window.
2. Submit a prompt while quota is blocked; run Show Status. If not Armed/Pending, run Diagnose Monitoring (Read-Only).
3. If the report finds a quota-failed matching turn, verify it can be saved without adopting any foreign-window thread. If the newest turn is not failed/interrupted, the official UI may have rejected the message **before any App Server turn was recorded**. That case requires a separately verified native IPC capture/explicit enrollment design and is not solved by scanning more threads.
4. Check \`ordinaryUsageAllowed\`, \`rateLimitReachedType\` and whether an actual reset time exists, without inventing reset times or sending requests while blocked.
5. Validate exact Local vs Remote extension-host installation using the extension host indicator and a real Codex owner. The GitHub Actions mocks cannot prove remote process account/store identity.


## 2026-11-09: exact Remote SSH conversation and UI placeholder Turn

A Codex Output \`Rebinding placeholder latest turn to incoming event conversationId=<UUID> turnId=<UUID>\` line provides a stronger **candidate identity** than a workspace-wide newest-thread scan. However, a UI placeholder lifecycle event is not conclusive evidence that the App Server persisted a completed/failed Turn, or that the user prompt was accepted.

The new VS Code command **Codex Auto Resume: Inspect Exact Thread (Read-Only)** asks for the two UUIDs separately, and performs a bounded, paginated \`thread/turns/list\` lookup through the same App Server executable and extension host. It distinguishes:
- exact Turn exists and has structured \`usageLimitExceeded\` or \`rateLimitExceeded\`;
- exact Turn exists but has \`completed\` / other non-quota status;
- UI-referenced Turn is absent from the bounded persisted history (potential transient placeholder or wrong App Server host);
- unavailable App Server read.

The report contains only hashed IDs, short allowlisted status/error categories, host identity, whether this window has a matching editor tab, and an account-quota summary. It is created as an unsaved editor document; it does not write \`workspaceState\`, choose a recovery action, dispatch an IPC message, or assume a placeholder is a recoverable failed turn. **An exact UUID provided by the user is a diagnostic locator, not automatic permission to restore a message.**

Native Remote SSH acceptance: paste the target \`conversationId\` and \`turnId\` from the same Codex Output line. If the exact Turn is missing, check whether the original prompt is visibly preserved in the Codex composer; do not create an inferred continuation from the screenshot or from the quota banner. If the Turn has a structured quota failure, investigate why normal window-scoped discovery did not register the target, preserving ownership and duplicate-send protections.

## Window-ownership hardening

An initially selected editor-backed recovery and an exact pending interruption
carry a durable `windowScoped` flag, including when no reset timestamp is
known. Promoting or manually selecting a backlog entry also sets this flag,
even if the backlog subsequently becomes empty. Before input preparation,
quota confirmation, and the final official-owner IPC preflight (including
after asynchronous input verification), a scoped record must still have its
exact editor tab in the current window. Closing or moving the tab preserves
the record without sending or applying stale Review choices. This does not
provide an authoritative window identity for sidebar-only sessions.

## Explicit sidebar enrollment (fallback)

The existing `thread-owner-discovery` IPC returns a host-wide client ID, not
an authoritative mapping to the current VS Code window. The installed
Windows official extension 26.1120.50957 exposes the Codex custom editor
and sidebar commands in its manifest, but no public window-to-thread
enumeration command was found there. This does not rule out a future
official API or constitute a native Remote SSH verification.

Use **Codex Auto Resume: Enroll Recovery Conversation** with the exact
conversationId from the Codex Output log, then explicitly confirm opening
that conversation as an editor. The command requires the matching custom
editor in this window, checks workspace membership and a recent structured
quota failure, excludes Primer conversations, and only queues the requested
identity. If mounting fails or no matching tab appears, no recovery is
enrolled. Keep the editor open; the existing window-scoped guard applies.
This is not automatic sidebar enumeration. Enrollment never approves an
input or submits a message, and existing records are not duplicated.
Native Local and Remote route verification is still required.

## Single-snapshot persistence

The controller now lazily migrates the legacy Armed, Pending and Backlog
keys into one versioned `codexAutoResume.recoveryState.v1` Memento value.
Promotion, manual selection, known-unsent deferral, pending-to-active
promotion and Disable each update all affected slots in a single write.
A missing snapshot permits migration; an invalid snapshot never falls
back to stale legacy keys. The legacy keys are retained for forensic
inspection, not kept synchronized. Do not downgrade to a build using
the legacy keys while this snapshot contains active or queued work.

The schema rejects duplicate conversation IDs and conflicting legacy
records. A rejected write blocks further dispatch in that controller until
reload; no synthetic success is reported. Same-controller stale transitions
are rejected. This closes the two-write crash window but does NOT provide
a compare-and-swap transaction across independent VS Code extension-host
Memento caches. Cross-window persistence isolation remains a release gate.

## Shared workspace file transaction (experimental)

For hosts that expose VS Code's workspace `storageUri`, the authoritative
snapshot is now stored under `storageUri/recovery-state.v2/data/state.json`.
It is not synchronized through Memento. The legacy keys (including
`recoveryState.v1`) are migration-only; do not downgrade or delete this
directory while recovery is outstanding. If a different nonempty legacy
cache conflicts with the migrated snapshot, that host fails closed and
preserves its old data for inspection. Empty windows without a storageUri
retain Memento-only behavior.

Writes use a process-owned local filesystem lock and an exact revision
compare-and-swap. The lock is installed as a populated directory by rename,
held only during local synchronous file operations, and released by rename
to a unique directory. Only an owner PID proven dead can be retired; its
nonempty retirement directory is retained to fence delayed contenders.
Updates fsync the temporary snapshot before atomic replacement. An
unavailable or corrupt storage path cannot authorize a send. A competing
revision aborts the current operation, including stale Review and pre-send
checks, and the next poll starts with fresh evidence.

The persisted snapshot belongs to the same VS Code workspace storage
location/profile, not to a globally authoritative window identity. No lock
is held across RPC, IPC or human dialogs. Native Windows/Remote SSH
extension-host storageUri equivalence, local-filesystem rename behavior,
and crash/restart acceptance are still required. This is process-crash
protection, not a claim of power-loss durability on every filesystem.

### Release fencing and contention

Normal release uses the same retirement destination as dead-owner retirement
and only compacts it after publishing a per-process monotonic release
watermark. A delayed contender checks that watermark after proving the old
PID dead, preventing it from retiring a successor when the old owner
released and then exited. No user input is stored in those lock metadata
files. Actual dead-owner retirement fences remain intact.

Identical recovery classifications do not rewrite the shared snapshot just
to refresh a diagnostic observation timestamp. A shared queue takes
precedence over the legacy direct Resume Now path. Conflicts before the
first IPC request release only the definitively unsent host dispatch claim.

## Overall review: interruption evidence and closed-window scheduling

A stored quota reason does not authorize a send if the exact latest Turn
now has a contradictory error or is not failed/interrupted. An older
exact structured-quota record can still tolerate a temporarily omitted
error, but a newly observed positive quota error must remain positive
through final IPC preflight. A nonterminal Turn with a stale error field
does not establish a fresh quota failure. A later quota-failed Turn of
the same tracked conversation is retained even if input-aware recovery
is disabled.

A closed/moved ordinary Armed editor yields to a different exact visible
queued conversation only after two independent available-quota reads
bound to that candidate, avoiding unconditional cross-window rotation.
Already-started dispatches may be reconciled by their exact persisted
identity without a visible editor, but that read-only reconciliation
cannot send. Ambiguous dispatches remain protected. Malformed persisted
dispatch markers and conflicting tracked/pending markers fail closed.

An already window-scoped recovery uses only an existing official IPC
owner. Automatic recovery does not reopen the sidebar or mount an editor
to manufacture its own ownership evidence. A legacy record observed in
an exact editor is pinned to that editor scope before awaiting history;
a different visible editor is affirmative contrary evidence. The no-tab
legacy sidebar-only fallback still lacks a native window identity and
is not a solution for pure-sidebar multi-window discovery.

Windows readers may briefly block the writer-directory rename during
normal release. The releasing process verifies its owner token and
retries sharing violations with bounded local waits. Persistent failure
is reported as uncertain (the snapshot may already be committed), leaving
the lock intact rather than claiming a safe rollback. Repeated quota
failure with no exhausted-window reset timestamp first persists the exact
pending Turn, then promotes it on an independent account observation.

## Real Windows host probe (2026-11-30)

Candidate d724419 installed into a temporary VS Code 1.148.0 profile
(extension host Node 24.22.1), with automatic recovery and Primer disabled
and official Codex absent. All 18 candidate commands registered.
A separate probe extension exercised the candidate's packaged
SharedRecoveryStore with its real ExtensionContext and synthetic legacy
records: migration, preserved approval metadata, restart with a different
host PID and unchanged committed revision, and independent workspace B
all passed. No real account or conversation was used.

Normal (non-test-mode) launch also read the migrated snapshot. A second
CLI `--new-window` for the same folder did not create another host in
the observed configuration. The built-in duplicate-workspace command
did create a second host with the same folder but a distinct untitled
workspace identity and storage path; the duplicate did not inherit the
queue. Global storage was the same. Do not equate identical cwd/folders
with identical workspace storage, and do not merge queues across distinct
workspace identities just from folder equality. Concurrent exact-storage
CAS remains verified by Node process tests, not by this VS Code duplicate
window experiment.

The new Diagnose Host Isolation command reports hashes of actual
Auto Resume storage paths and workspace identity, same-host global storage,
and visible editor counts without invoking App Server, IPC or quota calls.
Use it in real Local/SSH windows to establish the scope before testing
recovery. The installed official Codex 26.1120.50957 manifest did not
expose a window-local sidebar enumeration command; no matching log
samples were available from the inspected log locations. Pure-sidebar
automatic discovery and native IPC ownership still require evidence.

## Read-only IPC ownership diagnostics

Use Inspect IPC Owners (Read-Only) with exact conversation UUIDs or
leave blank for at most six current Codex editor tabs. The probe reads
only the official owner-discovery protocol version, connects using the
existing transport, and restricts outgoing request methods to initialize
and thread-owner-discovery. It declines incoming ownership requests and
never invokes the turn-start method, app-server, conversation mount,
state mutation or input review. Invalid/duplicate IDs are rejected.
A missing or ambiguous owner protocol, unavailable transport, and a
definitive no-client-found response remain distinct. The report uses
stable hashed IDs for same-host comparison and snapshots the current
editor set before and after lookup. Neither an owner nor an unchanged
editor set establishes an authoritative sidebar-to-window mapping.
Repeat the same exact ID after switching/closing/moving the UI.

The local IPC integration suite uses a private synthetic server on an
OS-native Windows named pipe or Unix domain socket, never the live Codex
socket. It verifies repeated observations and owner changes, declines
incoming ownership requests, checks malformed/self owner responses, and
asserts the exact two-method allowlist. These tests do not demonstrate
the official live owner-to-window relationship. A closed read-only
diagnostic connection cannot reconnect within the same probe.

### Installed Windows official bundle compatibility observation (2026-11-30)

The packaged diagnostic command registered and executed in isolated
VS Code 1.148.0 (Node 24.22.1); with official Codex absent it reported
official_missing without a socket request. The installed production
official version 26.1120.50957 has main entry out/extension.js
(3,425,256 bytes). The prior owner/start-turn method literals and numeric
version table were not found in that entry. This is a static compatibility
warning, not a live IPC result or proof that all owner mechanisms have
been removed. Do not infer a protocol version from another release or
treat protocol_unavailable as no_owner. A blank probe with zero exact
editor targets now checks the bundle protocol offline without opening
a socket. The live Local/Remote owner mapping remains unverified.

## New official version compatibility review

On Windows 26.1120.50957, the main bundle contained no old owner/start
method strings or legacy pipe path. Its conversation manager construction
contained `ipcBridge:null`, and 32 targeted runtime/conversation Webview
assets also did not expose the old method literals. The legacy named pipe
was absent in a metadata-only snapshot. These are bounded static/runtime
observations, not proof of a complete architecture or a supported
replacement API. The VS Code chat session item provider seen in the bundle
is a provider-side registration interface, not an external exact-session
submit API. No undocumented alternative was invoked.

A failed protocol, surface or owner lookup before startTurn now raises
a typed known-unsent error. Only an explicit no-client-found result is
a definitive no-owner result; malformed success responses fail closed.
Work recovery releases only its own known-unsent dispatch claim, retains
the exact interruption and replay plan, exposes UI Unavailable, and
backs off for two minutes before fresh quota confirmation. Once startTurn
has been invoked, errors remain ambiguous. A reused Primer may use its
dedicated direct writer only after a definitive no-owner result; transport
unavailability clears the unsent intent and defers. A new dedicated Primer
creation path is unchanged. This prevents a protocol incompatibility from
creating false in-flight claims or treating unknown ownership as absence.
No guessed protocol, direct work writer or generic chat submit fallback
was added. Live support for the new official version remains a release gate.

The ordinary IPC client also bounds connection establishment, rejects
malformed success responses, closes an errored socket, and never silently
reconnects a previously initialized client. If the connection disappears
after owner discovery and the startTurn boundary is invoked, the result
remains conservatively ambiguous; it cannot reuse that owner on a new
connection. No older official package was present in the inspected
Windows extension installation directory for side-by-side compatibility
testing; no downgrade was attempted.

## Shared App Server investigation (experimental, not a product fallback)

The installed CLI 0.171.0-alpha.13.2 exposes app-server --listen,
app-server proxy --sock, and managed daemon commands. Its generated
schema includes thread/resume, thread/read and thread/loaded/list.
The installed IDE manifest exposes a CLI executable override but no
documented shared App Server endpoint setting. The main bundle's ordinary
activation starts a private App Server; do not equate a separate daemon
with that same live IDE server. No local app-server process was observed
during the November 30 metadata snapshot, so absence of the legacy pipe
alone cannot prove removal on a running or remote host.

`scripts/probe-shared-app-server.cjs ABSOLUTE_CODEX_EXECUTABLE` is an
explicit, developer-only experiment. It starts a private socket in a
fresh temporary home with an isolated fixture provider, initializes two
proxy clients, creates a synthetic thread and checks whether both clients
observe and resume the same loaded identity. It never connects to an
existing daemon or accepts a real thread ID, never sends a Turn, and
does not change IDE settings or official extension code. The result tests
transport/loaded-thread sharing only; even a PASS does not establish
live IDE compatibility, correct permission/context propagation, input
approval routing, or a safe automatic submission path.

References:
- https://developers.openai.com/codex/app-server/
- https://github.com/openai/codex/issues/54683
- https://github.com/openai/codex/issues/61110

Do not automatically start/restart a daemon, redirect the official IDE
executable, or resume a real work thread merely because the installed
CLI supports a shared socket. Any such migration requires separate
explicitly authorized integration and genuine same-server evidence.

The first Windows probe failed before RPC initialization: the server
rejected the inherited temporary directory ACL as non-private. The probe
now restricts only its freshly created empty fixture directory to the
current Windows SID and verifies that ACL before launching. On Unix it
sets the directory mode to 0700. It does not weaken the server privacy
check or modify any pre-existing directory permissions.

The next Windows attempt created the private AF_UNIX entry, but Node's
existsSync/stat/lstat returned false/EACCES for that entry. A directory
listing is now only the readiness hint; proxy initialization is the
actual transport check. The app-server also spawned a plugin catalog Git
clone during startup (before any RPC). That fixture's process tree and
temporary files were specifically identified and removed. The probe
now disables plugins/apps/remote-plugin initialization and separately
denies Git protocols using isolated Git configuration. Child shutdown
observes the actual exit, then closes its own stdio handles rather than
waiting indefinitely on inherited handles. The Windows socket leaf is
removed using its exact fixture path if the server has exited.
These safeguards prevent recurrence of observed side effects; they are
not an OS network sandbox and cannot prove absence of all outbound traffic.

The first proxy initialize timed out because the proxy is a raw byte
bridge, not a JSONL stdio adapter. The Unix socket control protocol uses
HTTP Upgrade followed by WebSocket frames, as documented by App Server.
The developer-only probe now validates the upgrade, masks client frames,
bounds payloads, and handles fragmented server text and ping/pong. Its
codec is tested separately; it is not a production replacement transport.

Both isolated native proxy clients initialized and observed the same
newly loaded thread. Empty thread resume returned -32600 / no rollout
found, not active-writer conflict. Default mode records that outcome.
Optional --fixture-turns uses a two-response SSE fixture bound only
to 127.0.0.1 on an ephemeral port; no bearer token or upstream proxy.
Only the newly created fixture ID and fixed synthetic input may be
used. The mode attempts persisted same-thread resume and cross-client
completion/history without real model quota; it is not a product
transport and does not establish live IDE integration.

### Native shared-server experiment result (2026-11-30)

Windows, official extension 26.1120.50957 / bundled CLI
0.171.0-alpha.13.2. At 2f12c54, the no-turn probe passed (two
initialized proxy clients, one shared loaded identity, explicit
no-rollout result for empty thread, zero model/turn requests).
The synthetic-turn probe passed its first complete run plus three
consecutive independent repeat runs. Each run created a fresh private
server and fixture, completed two turns through two different clients
on the same thread, delivered the second completion to the first
client, and read back exactly the two completed turn IDs. Each run
made exactly two requests to its loopback fixture and zero real
conversation targets; the fixture rejected zero requests. Each final
run verified cleanup complete. Full Windows regression: 476 total,
475 passed, 0 failed, 1 skipped (existing symlink-permission case).
No changes to production src, package configuration or installed
extension; no production VSIX rebuild was necessary.

**Scope:** shared App Server is a viable transport at the native
protocol layer. It does not prove that the official VS Code webview
can be connected to this same server, or that UI context, approvals,
account isolation, replay safety and window ownership are preserved.
The local snapshot did not contain an active IDE app-server. The
installed extension exposes a CLI executable override but no explicit
shared endpoint setting. Do not deploy a wrapper or switch a live
IDE/daemon automatically. The next experiment, if pursued, is a
disposable official-IDE profile with synthetic provider and an explicitly
isolated transport adapter, followed by end-to-end UI event and context
checks; otherwise retain the existing fail-closed transport behavior.

## Isolated actual IDE experiment

`scripts/probe-shared-ide.cjs ABSOLUTE_CODE_EXE OFFICIAL_EXTENSION_DIR`
is a developer-only Windows experiment, not a supported installation
method. The official package is copied to an isolated extensions dir.
The official CLI override is development-only per its manifest.
A fixture-only launcher accepts exactly the observed IDE app-server
arguments; it does not enable Windows Sandbox Service or Code Mode.
It translates JSONL to the private WebSocket via the existing test
codec. The bridge allowlist rejects turn/start, thread/start, login,
rate-limit calls, arbitrary IDs, provider overrides and server approval
requests. Only an external test client can submit the fixed two
synthetic turns. The second is gated on actual official activation,
initialize, exact custom editor and successful exact thread request.
The driver verifies forwarded completion and editor presence, not
rendered Webview content. A sign-in/unsupported-method gate is a partial
result, not grounds to spoof authentication or disable production
permissions. No installed extension or production src is modified.

### Actual Windows official IDE shared-server result (2026-11-30)

At ebc3d14, VS Code 1.148.0 with a copied official extension
26.1120.50957 and bundled CLI 0.171.0-alpha.13.2 passed
`scripts/probe-shared-ide.cjs` (exit 0, 50.43 seconds).
The disposable profile verified the exact executable identity,
workspace, token, extension installation boundary, and absence of
production Auto Resume. It activated the unmodified official
extension, initialized the shared App Server through the compiled
fixture launcher, opened the exact synthetic custom editor, and
observed successful thread/read, thread/resume, thread/turns/list,
thread/items/list and thread/attachment/list responses. The external
client submitted its second fixed synthetic turn only after the
successful resume/subscription evidence. The adapter forwarded the
completion with the exact second Turn fingerprint to the IDE stdio
boundary; the driver still observed the same editor. Independent
server history contained exactly two completed turns, with exactly
two loopback fixture model requests and zero real conversation
targets or rejected fixture model requests. Cleanup complete.

The initial runs exposed case-sensitive Windows path comparison,
buffered .NET redirected streams (a real small message arrived
only at EOF), and legitimate IDE resume metadata rejected by the
experimental allowlist. The launcher now flushes each chunk and
has a native small-request-before-EOF test. The final experiment
accepts matching fixture cwd/rollout/provider, bounded reasoning
settings, and the observed Pages artifact tool disablement only
(enabled:false, no approval or extra attributes). It never grants
a tool approval or changes the provider or sandbox. Unknown config
overrides and unauthorized methods remain blocked. Full Windows
regression: 482 tests, 481 pass, 0 fail, 1 existing symlink skip.
No production src or package configuration changed.

**Limits / release gate:** PASS means actual official extension host
transport and exact fixture subscription plus completion forwarding,
not direct observation of rendered Webview content or proof of all
official UI features. The experiment deliberately denies some official
requests (including login, quota, tool/feature changes, sandbox
service checks). The override is explicitly development-only. No
production deployment, daemon migration, real credentials, real
session, or Remote SSH validation was performed. The isolated provider
and test-only guards are not an OS network sandbox. Before considering
a production shared-server adapter, verify UI-visible event/history,
startup/lifecycle, exact host identity, account and permission
semantics, user approval routing, reconnect and independent windows.
Do not promote this probe to a general-purpose transparent proxy or
change the user's real CLI executable setting.

## Shared transport productization: connection and subscription fence

The experiment established a usable wire transport but not a production
authority to send. The first production-side primitive is
`src/sharedAppServerBinding.ts`: an in-memory ledger for one pinned IDE
connection, with explicit server/window/connection generations. Only an
observed successful exact thread/resume response on that connection
creates subscription evidence. Lists, matching cwd, read results, or an
arbitrary local daemon never confer that evidence. The ledger rejects
stale and out-of-order replies, invalidates on unsubscribe, disconnect,
unknown mutations and server-initiated requests (including approvals),
and fences snapshots on target notifications. A context digest contains
only a fingerprint of observed settings; it is not an attestation of
effective policy or an input approval. No raw conversation history or
configuration is persisted by the ledger.

The next layer must supply trusted per-window process/channel identity,
route server requests to the genuine UI, and verify context/permission
semantics before exposing a submission operation. The ledger itself
does not start a server, discover an endpoint, submit a Turn, grant
approval, modify official settings, or register a production connector.
No automatic fallback to shared-server writes based on version, a
user-supplied socket, or a matching thread ID is permitted. Legacy IPC
behavior stays unchanged until the new connector meets its release gates.

### First live binding result

At d8b025d the actual official IDE probe passed (52.39s).
The earlier real-host run revealed config/read pipelined before the
initialize response. The ledger now accepts recognized read-only
requests in that handshake, but no resume or mutation until initialize
succeeds. The actual exact resume created a binding; the private
challenge on the live bridge returned current=true. The external
synthetic second turn completed, and the original binding snapshot
was fenced. This is observation on the private fixture channel, not
an atomic cross-client submission lock.

`src/sharedTurnAttempt.ts` adds a one-use dispatch boundary. It
pins the observed binding and separately identified writer, checks
the exact latest thread/Turn/status, invokes a mandatory final
guard, and rechecks both generations immediately before calling the
port. Errors before that call are known-unsent; any exception or
malformed acceptance at/after it is delivery-unknown. A repeated
call on the same attempt is rejected and no second route is tried.
The port is an internal trusted-adapter seam, not an endpoint or
configuration entry. These checks cannot replace broker-side
arbitration of concurrent writers, real effective policy and user
approval routing, or the existing controller's durable claim.

### Guarded native fixture result

At 3b71737 the actual official VS Code 1.148.0 / Codex 26.1120.50957
shared IDE fixture passed two independent runs (51.80s and 50.84s).
The compiled binding and SharedTurnAttempt execute in the bridge
process. A second external client explicitly connects to the same
private fixture server, resumes only the synthetic thread, and reads
its exact latest Turn. The one-use attempt verifies the pinned IDE
binding, writer generation and fixed synthetic baseline, invokes the
fixture authorization guard and submits once. Each successful run
observed exactly two completed turns, two loopback model requests,
the exact second completion at the official stdio boundary, a fenced
prior binding, no real conversation targets, and complete fixture
cleanup. A warning notification fenced the prior snapshot after
submission. It was not interpreted as a new user turn or an approval.

The first native guarded run cancelled before startTurn because
the subscription revision changed during the external read. Its
report contained zero guarded startTurn requests and one fixture
model request. The fixture now separates external connection/resume
preparation from the attempt, observes a short stable binding before
capturing it, and records the method of any subsequent invalidation.
This does not weaken the final checks, retry cancelled attempts, or
provide an atomic server-side compare-and-send.

Final Windows regression: 496 tests, 495 passed, zero failures,
one existing symlink-permission skip. Five repeat runs of the 14
new binding and dispatch tests: 70/70 passed. git diff --check passed.
The production controller, settings and installed extension are
unchanged. This is a candidate transport primitive exercised on a
synthetic completed baseline, not a real quota recovery. Neither
the fixture generation IDs nor a subscription digest authenticate
an arbitrary external endpoint. The next production integration
requires an actual managed per-window channel identity, lifecycle
and concurrent-writer arbitration, effective settings and approval
routing verification, and integration with the existing durable
claim. Rendered Webview synchronization and Remote SSH remain
unverified. No production adapter is enabled.
