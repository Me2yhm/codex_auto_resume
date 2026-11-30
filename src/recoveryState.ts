import type { Memento } from "vscode";
import type { ArmedResume, PendingQuotaInterruption } from "./types";
import { isArmedResume, readRecoveryBacklog, RECOVERY_BACKLOG_KEY } from "./recoveryQueue";

export const RECOVERY_STATE_KEY = "codexAutoResume.recoveryState.v1";
export const LEGACY_ARMED_KEY = "codexAutoResume.armed";
export const LEGACY_PENDING_KEY = "codexAutoResume.pendingQuotaCandidate";

export interface RecoveryState {
  schemaVersion: 1;
  armed?: ArmedResume;
  pending?: PendingQuotaInterruption;
  backlog: ArmedResume[];
}

function isPending(value: unknown): value is PendingQuotaInterruption {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.threadId === "string" && item.threadId.length > 0 &&
    typeof item.cwd === "string" && typeof item.turnId === "string" && item.turnId.length > 0 &&
    typeof item.observedAtMs === "number" && Number.isFinite(item.observedAtMs) &&
    (item.reason === undefined || ["usageLimitExceeded", "rateLimitExceeded", "rateLimitReached"].includes(String(item.reason))) &&
    (item.windowScoped === undefined || item.windowScoped === true);
}

export function validateRecoveryState(value: unknown): RecoveryState {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid saved recovery state");
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1 || !Array.isArray(record.backlog) ||
      (record.armed !== undefined && !isArmedResume(record.armed)) ||
      (record.pending !== undefined && !isPending(record.pending))) throw new Error("Invalid saved recovery state");
  const backlog = readRecoveryBacklog(record.backlog);
  const ids = new Set(backlog.map(item => item.threadId.toLowerCase()));
  for (const item of [record.armed as ArmedResume | undefined, record.pending as PendingQuotaInterruption | undefined]) {
    if (!item) continue;
    const id = item.threadId.toLowerCase();
    if (ids.has(id)) throw new Error("Invalid duplicate conversation in saved recovery state");
    ids.add(id);
  }
  return { schemaVersion: 1, armed: record.armed as ArmedResume | undefined,
    pending: record.pending as PendingQuotaInterruption | undefined, backlog };
}

export function sameRecoveryState(a: RecoveryState, b: RecoveryState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Lazy read-only migration. A committed snapshot (including an empty one)
 * is always authoritative. Legacy records are never used as fallback for
 * an invalid snapshot. Retain old keys untouched for forensic recovery.
 */
export function readRecoveryState(storage: Pick<Memento, "get">): RecoveryState {
  const saved = storage.get<unknown>(RECOVERY_STATE_KEY);
  if (saved !== undefined) return validateRecoveryState(saved);
  const armed = storage.get<ArmedResume>(LEGACY_ARMED_KEY);
  let pending = storage.get<PendingQuotaInterruption>(LEGACY_PENDING_KEY);
  let backlog = readRecoveryBacklog(storage.get<unknown>(RECOVERY_BACKLOG_KEY));
  // Earlier two-write promotion could leave a duplicate. Only collapse
  // identical records (with the newer window guard) and matching pending
  // observations, never conflicting input or transport evidence.
  if (armed && isArmedResume(armed)) {
    backlog = backlog.filter(item => {
      if (item.threadId.toLowerCase() !== armed.threadId.toLowerCase()) return true;
      const a = { ...armed, windowScoped: true };
      const b = { ...item, windowScoped: true };
      if (JSON.stringify(a) !== JSON.stringify(b) || (item.windowScoped && !armed.windowScoped)) {
        throw new Error("Conflicting legacy recovery records; preserved for manual inspection");
      }
      return false;
    });
    if (pending && isPending(pending) && pending.threadId.toLowerCase() === armed.threadId.toLowerCase()) {
      if (armed.interruptedTurnId !== pending.turnId || armed.cwd !== pending.cwd ||
          (pending.reason && pending.reason !== armed.reason) || (pending.windowScoped && !armed.windowScoped)) {
        throw new Error("Conflicting legacy pending recovery; preserved for manual inspection");
      }
      pending = undefined;
    }
  }
  return validateRecoveryState({ schemaVersion: 1, armed, pending, backlog });
}
