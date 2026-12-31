import type { ArmedResume } from "./types";

/** Legacy backlog key, retained solely for migration. */
export const RECOVERY_BACKLOG_KEY = "codexAutoResume.recoveryBacklog.v1";
export const MAX_RECOVERY_BACKLOG = 64;

function optionalId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.trim().length > 0);
}
function optionalTime(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}
function validDispatch(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.sentAtMs === "number" && Number.isFinite(row.sentAtMs) && row.sentAtMs >= 0 &&
    optionalId(row.beforeTurnId) && optionalId(row.hostClaimToken) &&
    (row.hostClaimToken === undefined || row.beforeTurnId !== undefined);
}

export function isArmedResume(value: unknown): value is ArmedResume {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.threadId === "string" && item.threadId.length > 0 &&
    typeof item.cwd === "string" &&
    typeof item.armedAtMs === "number" && Number.isFinite(item.armedAtMs) &&
    typeof item.resetAtMs === "number" && Number.isFinite(item.resetAtMs) &&
    typeof item.reason === "string" &&
    ["usageLimitExceeded", "rateLimitExceeded", "rateLimitReached"].includes(item.reason) &&
    optionalId(item.interruptedTurnId) && optionalId(item.resumeTurnId) &&
    optionalId(item.replaySourceTurnId) && optionalId(item.replayTurnId) &&
    optionalTime(item.resumeStartedAtMs) && optionalTime(item.resumeInProgressSinceMs) &&
    (item.replayAttempts === undefined || (typeof item.replayAttempts === "number" &&
      Number.isSafeInteger(item.replayAttempts) && item.replayAttempts >= 0)) &&
    validDispatch(item.dispatchPending) &&
    !(item.resumeTurnId !== undefined && item.dispatchPending !== undefined) &&
    (item.windowScoped === undefined || item.windowScoped === true);
}

/** Invalid persisted data fails closed rather than silently losing saved input. */
export function readRecoveryBacklog(value: unknown): ArmedResume[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_RECOVERY_BACKLOG) {
    throw new Error("Invalid multi-session recovery backlog; preserved for manual inspection");
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isArmedResume(entry) || seen.has(entry.threadId.toLowerCase())) {
      throw new Error("Invalid or duplicate multi-session recovery record; preserved for manual inspection");
    }
    seen.add(entry.threadId.toLowerCase());
  }
  return value as ArmedResume[];
}

/** Never replace a queued input snapshot while an older record is unresolved. */
export function enqueueRecovery(
  backlog: ArmedResume[],
  record: ArmedResume,
  activeThreadId?: string,
): ArmedResume[] {
  const id = record.threadId.toLowerCase();
  if (id === activeThreadId?.toLowerCase() || backlog.some(item => item.threadId.toLowerCase() === id)) {
    return backlog;
  }
  if (backlog.length >= MAX_RECOVERY_BACKLOG) return backlog;
  return [...backlog, record];
}

export function eligibleForAutoResume(entry: ArmedResume): boolean {
  return entry.recoveryPlan?.action !== "needs_review";
}

export function selectNextRecovery(
  backlog: ArmedResume[],
  skipReview: boolean,
): { selected: ArmedResume; remaining: ArmedResume[] } | undefined {
  // Uncertain dispatches must be reconciled before dispatching another entry.
  const pending = backlog.findIndex(item => item.dispatchPending || item.resumeTurnId);
  const index = pending >= 0 ? pending
    : backlog.findIndex(item => !skipReview || eligibleForAutoResume(item));
  if (index < 0) return undefined;
  return { selected: backlog[index], remaining: backlog.filter((_, i) => i !== index) };
}

export function recoveryQueueSummary(active: ArmedResume | undefined, backlog: ArmedResume[]): {
  total: number;
  requiresReview: number;
  verifying: number;
  ready: number;
} {
  const entries = [...(active ? [active] : []), ...backlog.filter(item => item.threadId !== active?.threadId)];
  return {
    total: entries.length,
    requiresReview: entries.filter(item => item.recoveryPlan?.action === "needs_review").length,
    verifying: entries.filter(item => item.dispatchPending || item.resumeTurnId).length,
    ready: entries.filter(item => eligibleForAutoResume(item) && !item.dispatchPending && !item.resumeTurnId).length,
  };
}
