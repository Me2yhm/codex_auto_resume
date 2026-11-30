import type { SharedAppServerBinding, SharedBindingSnapshot } from "./sharedAppServerBinding";

/**
 * Single-attempt transport boundary for a future shared-server connector.
 *
 * A matching binding is only subscription evidence. A trusted connector
 * must also serialize official/user writes, preserve effective settings
 * and route real approval requests to the IDE. This class does NOT supply
 * that authority, discover a server, attach to a process or grant approval.
 * The existing controller's durable dispatch claim and final input/quota
 * guard remain mandatory for production integration.
 */
export interface SharedWriterIdentity {
  readonly serverInstance: string;
  readonly windowInstance: string;
  /** Unique to the actual external client connection, never recycled. */
  readonly writerInstance: string;
}
export interface SharedLatestTurn {
  readonly threadId: string;
  readonly turnId: string;
  readonly status: string;
}
export interface SharedTurnPort {
  /** Returns undefined when the pinned channel is disconnected. */
  identity(): SharedWriterIdentity | undefined;
  readLatest(threadId: string): Promise<SharedLatestTurn | undefined>;
  /** Must submit on this exact channel, never reconnect or fall back.
   * The trusted adapter owns the already verified input/settings encoding.
   */
  startTurn(threadId: string): Promise<{ turnId: string }>;
}
export type SharedTurnAttemptResult =
  | { status: "not_sent"; reason: "binding_changed" | "writer_changed" | "history_changed" | "preflight_failed" }
  | { status: "accepted"; turnId: string }
  | { status: "delivery_unknown" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function sameId(a: string, b: string): boolean {
  return UUID.test(a) && UUID.test(b) && a.toLowerCase() === b.toLowerCase();
}
function sameWriter(a: SharedWriterIdentity | undefined, b: SharedWriterIdentity): boolean {
  return !!a && a.serverInstance === b.serverInstance && a.windowInstance === b.windowInstance &&
    a.writerInstance === b.writerInstance;
}

export class SharedTurnAttempt {
  private used = false;
  private readonly snapshot: SharedBindingSnapshot;
  private readonly expected: SharedLatestTurn;

  constructor(
    private readonly binding: SharedAppServerBinding,
    snapshot: SharedBindingSnapshot,
    private readonly port: SharedTurnPort,
    expected: SharedLatestTurn,
    private readonly beforeStartTurn: () => Promise<void>,
  ) {
    // Copy primitive-only evidence. A caller cannot mutate its object while
    // an RPC or final input guard is pending.
    this.snapshot = Object.freeze({ ...snapshot });
    this.expected = Object.freeze({ ...expected });
  }

  async execute(): Promise<SharedTurnAttemptResult> {
    // A repeated call must not return a fresh known-unsent result for an
    // earlier in-flight/accepted attempt. The owner must reconcile it.
    if (this.used) throw new Error("Shared Turn attempt already used");
    this.used = true;
    let writer: SharedWriterIdentity;
    try {
      if (!this.binding.isCurrent(this.snapshot) ||
          !sameId(this.snapshot.threadId, this.expected.threadId) ||
          !UUID.test(this.expected.turnId) || !this.expected.status) {
        return { status: "not_sent", reason: "binding_changed" };
      }
      const identity = this.port.identity();
      if (!identity || identity.serverInstance !== this.snapshot.serverInstance ||
          identity.windowInstance !== this.snapshot.windowInstance || !UUID.test(identity.writerInstance)) {
        return { status: "not_sent", reason: "writer_changed" };
      }
      writer = Object.freeze({ ...identity });
      const latest = await this.port.readLatest(this.snapshot.threadId);
      if (!latest || !sameId(latest.threadId, this.expected.threadId) ||
          !sameId(latest.turnId, this.expected.turnId) || latest.status !== this.expected.status) {
        return { status: "not_sent", reason: "history_changed" };
      }
      if (!this.binding.isCurrent(this.snapshot)) return { status: "not_sent", reason: "binding_changed" };
      if (!sameWriter(this.port.identity(), writer)) return { status: "not_sent", reason: "writer_changed" };
      await this.beforeStartTurn();
      // The guard can yield for state/history/attachment verification.
      // Do not read another asynchronous value between this final fence
      // and calling the pinned port. This is not a backend compare-and-set:
      // a production broker must still arbitrate other writers.
      if (!this.binding.isCurrent(this.snapshot)) return { status: "not_sent", reason: "binding_changed" };
      if (!sameWriter(this.port.identity(), writer)) return { status: "not_sent", reason: "writer_changed" };
    } catch {
      return { status: "not_sent", reason: "preflight_failed" };
    }

    // Dispatch boundary. Even a synchronous throw or a malformed success
    // cannot prove that no Turn was created. Never call another transport.
    try {
      const result = await this.port.startTurn(this.snapshot.threadId);
      if (!result || !UUID.test(result.turnId) || sameId(result.turnId, this.expected.turnId)) {
        return { status: "delivery_unknown" };
      }
      return { status: "accepted", turnId: result.turnId };
    } catch {
      return { status: "delivery_unknown" };
    }
  }
}
