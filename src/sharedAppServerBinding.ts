import { createHash, randomUUID } from "crypto";

/**
 * One observed IDE client connection to one app-server instance.
 *
 * This is a subscription/epoch fence, NOT a credential, a server discovery
 * mechanism, an approval, or proof of rendered UI state. Its owner must bind
 * the two instance identifiers to the actual launched processes/channels.
 * A read/list result or a matching cwd can never create a subscription.
 * No production connector is registered until the lifecycle and permission
 * gates in docs/single-window-multi-session-recovery.md have been verified.
 */
type RecordValue = Record<string, unknown>;
type RequestId = string | number;
interface Pending {
  kind: "initialize" | "resume" | "read" | "other";
  threadId?: string;
  serial: number;
  requestFingerprint?: string;
}
interface Subscription {
  serial: number;
  revision: number;
  contextFingerprint: string;
}
export interface SharedBindingSnapshot {
  readonly serverInstance: string;
  readonly windowInstance: string;
  readonly connectionInstance: string;
  readonly threadId: string;
  readonly subscriptionSerial: number;
  readonly revision: number;
  readonly contextFingerprint: string;
}
const MAX_PENDING = 256;
const MAX_SUBSCRIPTIONS = 128;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_ONLY = new Set([
  "thread/list", "thread/loaded/list", "thread/read", "thread/turns/list", "thread/items/list",
  "thread/attachment/list", "thread/goal/get", "model/list", "config/read",
  "configRequirements/read", "experimentalFeature/list", "permissionProfile/list",
  "collaborationMode/list", "mcpServerStatus/list", "plugin/installed",
]);
const END_SUBSCRIPTION = new Set([
  "thread/unsubscribe", "thread/archive", "thread/delete", "thread/stop",
  "thread/closed", "thread/archived", "thread/deleted", "thread/unsubscribed",
  "thread/settings/update", "thread/settings/updated",
]);
function asRecord(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}
function id(value: unknown): value is RequestId {
  return (typeof value === "string" && value.length > 0 && value.length <= 256) ||
    (typeof value === "number" && Number.isSafeInteger(value));
}
function threadId(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
}
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function success(message: RecordValue): boolean {
  return Object.hasOwn(message, "result") && !Object.hasOwn(message, "error");
}

export class SharedAppServerBinding {
  readonly connectionInstance = randomUUID();
  private initialized = false;
  private closed = false;
  private serial = 0;
  private revision = 0;
  private pending = new Map<RequestId, Pending>();
  private serverRequests = new Set<RequestId>();
  private latestResume = new Map<string, number>();
  private subscriptions = new Map<string, Subscription>();

  constructor(readonly serverInstance: string, readonly windowInstance: string) {
    if (!UUID.test(serverInstance) || !UUID.test(windowInstance)) throw new Error("Invalid shared connection identity");
  }

  get connected(): boolean { return !this.closed && this.initialized; }

  /** Called only for messages actually crossing the pinned IDE channel.
   * A transport error must close this object, never recycle it on reconnect.
   */
  observeClient(raw: unknown): void {
    if (this.closed) return;
    const msg = asRecord(raw);
    if (!msg) { this.close(); return; }
    if (typeof msg.method !== "string") {
      // Responses to server requests are observed, never manufactured here.
      if (!id(msg.id) || !this.serverRequests.delete(msg.id) ||
          !(Object.hasOwn(msg, "result") !== Object.hasOwn(msg, "error"))) { this.close(); return; }
      this.invalidateAll();
      return;
    }
    const params = asRecord(msg.params) ?? {};
    const target = threadId(params.threadId);
    if (msg.method === "initialized" && msg.id === undefined) return;
    if (!id(msg.id) || this.pending.has(msg.id) || this.pending.size >= MAX_PENDING) {
      this.close(); return;
    }
    const serial = ++this.serial;
    if (msg.method === "initialize") {
      // The server connection must never be re-initialized under an old epoch.
      if (this.initialized || this.pending.size) { this.close(); return; }
      this.pending.set(msg.id, { kind: "initialize", serial });
      return;
    }
    const readOnly = READ_ONLY.has(msg.method) ||
      (msg.method === "account/read" && [undefined,null,false].includes(params.refreshToken as undefined | null | false));
    // Real official IDE pipelines config/read behind initialize before
    // the response arrives. Accept only recognized reads during that
    // handshake; a resume, mutation or uninitialized client is still
    // forbidden. An unsuccessful initialize retires the entire epoch.
    if (!this.initialized) {
      if (readOnly && [...this.pending.values()].some(row => row.kind === "initialize")) {
        this.pending.set(msg.id, { kind: "read", serial });
        return;
      }
      this.close(); return;
    }
    if (msg.method === "thread/resume") {
      if (!target) { this.close(); return; }
      this.invalidateThread(target);
      if (this.latestResume.size >= MAX_SUBSCRIPTIONS) { this.close(); return; }
      this.latestResume.set(target, serial);
      try {
        this.pending.set(msg.id, { kind: "resume", threadId: target, serial, requestFingerprint: digest(params) });
      } catch { this.close(); }
      return;
    }
    if (readOnly) {
      this.pending.set(msg.id, { kind: "read", serial });
      return;
    }
    // Mutating and unrecognized requests cannot preserve an old proof.
    // A new successful resume is required after such a request. Never
    // interpret an unknown RPC as a read merely because its name ends in /read.
    if (target && (END_SUBSCRIPTION.has(msg.method) || ["turn/start", "turn/steer", "turn/interrupt", "turn/addUserMessage"].includes(msg.method))) {
      this.invalidateThread(target);
    } else {
      this.invalidateAll();
    }
    this.pending.set(msg.id, { kind: "other", threadId: target, serial });
  }

  observeServer(raw: unknown): void {
    if (this.closed) return;
    const msg = asRecord(raw);
    if (!msg) { this.close(); return; }
    if (typeof msg.method === "string") {
      if (msg.id !== undefined) {
        // Approval, input, auth and any other server request suspend binding
        // until the real IDE resolves it and a fresh resume is observed.
        if (!id(msg.id) || this.serverRequests.has(msg.id) || this.serverRequests.size >= MAX_PENDING) {
          this.close(); return;
        }
        this.serverRequests.add(msg.id);
        this.invalidateAll();
        return;
      }
      const params = asRecord(msg.params) ?? {};
      const target = threadId(params.threadId);
      if (target && END_SUBSCRIPTION.has(msg.method)) {
        this.invalidateThread(target);
      } else if (target) {
        // Even passive turn notifications fence a captured snapshot. They
        // don't by themselves prove the IDE subscribed or rendered anything.
        const existing = this.subscriptions.get(target);
        if (existing) this.subscriptions.set(target, { ...existing, revision: ++this.revision });
      } else if (/^(account\/|config\/|permission|model\/)/.test(msg.method)) {
        this.invalidateAll();
      }
      return;
    }
    if (!id(msg.id)) { this.close(); return; }
    const pending = this.pending.get(msg.id);
    if (!pending) { this.close(); return; }
    this.pending.delete(msg.id);
    if (pending.kind === "initialize") {
      if (!success(msg) || !asRecord(msg.result)) { this.close(); return; }
      this.initialized = true;
      return;
    }
    if (pending.kind !== "resume") return;
    const target = pending.threadId!;
    if (this.latestResume.get(target) !== pending.serial) return;
    // A later conflicting operation invalidates the resume, even if the
    // response arrived successfully. A failed or mismatched result is
    // not positive ownership evidence.
    this.latestResume.delete(target);
    if (!success(msg) || this.serverRequests.size || this.hasOtherPending()) return;
    const result = asRecord(msg.result);
    const thread = asRecord(result?.thread);
    if (threadId(thread?.id) !== target) return;
    if (this.subscriptions.size >= MAX_SUBSCRIPTIONS) { this.close(); return; }
    // Store a digest, not prompts, history, credentials, config or paths.
    // This fingerprints observed resume metadata; it does NOT certify the
    // effective policy or authorize replay. The adapter must separately prove
    // the complete settings/approval semantics before enabling any send path.
    try {
      const contextFingerprint = digest({
        request: pending.requestFingerprint,
        cwd: result?.cwd ?? thread?.cwd,
        model: result?.model,
        modelProvider: result?.modelProvider ?? thread?.modelProvider,
        approvalPolicy: result?.approvalPolicy,
        approvalsReviewer: result?.approvalsReviewer,
        sandbox: result?.sandbox,
        permissions: result?.permissions,
        reasoningEffort: result?.reasoningEffort,
      });
      this.subscriptions.set(target, { serial: pending.serial, revision: ++this.revision, contextFingerprint });
    } catch { this.close(); }
  }

  capture(rawThreadId: string): SharedBindingSnapshot | undefined {
    const target = threadId(rawThreadId);
    if (!target || !this.connected || this.serverRequests.size || this.hasOtherPending() || this.latestResume.has(target)) return undefined;
    const subscription = this.subscriptions.get(target);
    if (!subscription) return undefined;
    return Object.freeze({
      serverInstance: this.serverInstance, windowInstance: this.windowInstance,
      connectionInstance: this.connectionInstance, threadId: target,
      subscriptionSerial: subscription.serial, revision: subscription.revision,
      contextFingerprint: subscription.contextFingerprint,
    });
  }

  isCurrent(snapshot: SharedBindingSnapshot): boolean {
    const now = this.capture(snapshot.threadId);
    return !!now && now.serverInstance === snapshot.serverInstance && now.windowInstance === snapshot.windowInstance &&
      now.connectionInstance === snapshot.connectionInstance && now.subscriptionSerial === snapshot.subscriptionSerial &&
      now.revision === snapshot.revision && now.contextFingerprint === snapshot.contextFingerprint;
  }

  close(): void {
    this.closed = true;
    this.initialized = false;
    this.pending.clear();
    this.serverRequests.clear();
    this.invalidateAll();
  }

  private hasOtherPending(): boolean {
    return [...this.pending.values()].some(row => row.kind === "other");
  }
  private invalidateThread(target: string): void {
    this.subscriptions.delete(target);
    this.latestResume.delete(target);
    ++this.revision;
  }
  private invalidateAll(): void {
    this.subscriptions.clear();
    this.latestResume.clear();
    ++this.revision;
  }
}
