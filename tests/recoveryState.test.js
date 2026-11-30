const assert = require("node:assert/strict");
const test = require("node:test");
const { createMemoryMemento } = require("./helpers/controllerHarness");
const { readRecoveryState, validateRecoveryState, RECOVERY_STATE_KEY, LEGACY_ARMED_KEY, LEGACY_PENDING_KEY } = require("../dist/recoveryState");
const { RECOVERY_BACKLOG_KEY } = require("../dist/recoveryQueue");
const a = { threadId: "A", cwd: "/workspace", armedAtMs: 1000, resetAtMs: 2000,
  reason: "usageLimitExceeded", interruptedTurnId: "failed-a" };
const b = { ...a, threadId: "B", interruptedTurnId: "failed-b", windowScoped: true };

test("legacy migration is read-only and a committed empty snapshot never resurrects old slots", async () => {
  const storage = createMemoryMemento({ [LEGACY_ARMED_KEY]: a, [RECOVERY_BACKLOG_KEY]: [b] });
  assert.equal(readRecoveryState(storage).armed, a);
  assert.deepEqual(readRecoveryState(storage).backlog, [b]);
  assert.equal(storage.updates.length, 0);
  await storage.update(RECOVERY_STATE_KEY, { schemaVersion: 1, backlog: [] });
  assert.equal(readRecoveryState(storage).armed, undefined);
  assert.deepEqual(readRecoveryState(storage).backlog, []);
  assert.equal(storage.get(LEGACY_ARMED_KEY), a);
});

test("invalid current snapshot never falls back to valid legacy records", () => {
  const storage = createMemoryMemento({ [LEGACY_ARMED_KEY]: a, [RECOVERY_STATE_KEY]: { schemaVersion: 999, backlog: [] } });
  assert.throws(() => readRecoveryState(storage), /Invalid/);
  assert.equal(storage.updates.length, 0);
});

test("snapshot rejects duplicate active, pending and queued IDs including case variants", () => {
  assert.throws(() => validateRecoveryState({ schemaVersion: 1, armed: a, backlog: [{ ...a, threadId: "a" }] }), /duplicate/);
  assert.throws(() => validateRecoveryState({ schemaVersion: 1, backlog: [b],
    pending: { threadId: "B", cwd: "/workspace", turnId: "failed-b", observedAtMs: 1000 } }), /duplicate/);
});

test("legacy promotion duplicates collapse only if saved evidence agrees", () => {
  const storage = createMemoryMemento({ [LEGACY_ARMED_KEY]: { ...b }, [RECOVERY_BACKLOG_KEY]: [{ ...b }] });
  assert.deepEqual(readRecoveryState(storage).backlog, []);
  const conflict = createMemoryMemento({ [LEGACY_ARMED_KEY]: b,
    [RECOVERY_BACKLOG_KEY]: [{ ...b, interruptedTurnId: "other" }] });
  assert.throws(() => readRecoveryState(conflict), /Conflicting/);
  assert.equal(conflict.updates.length, 0);
});

test("legacy matching pending after active write is safely reconciled, conflicting evidence is retained", () => {
  const pending = { threadId: "A", cwd: "/workspace", turnId: "failed-a", observedAtMs: 1000, reason: "usageLimitExceeded" };
  assert.equal(readRecoveryState(createMemoryMemento({ [LEGACY_ARMED_KEY]: a, [LEGACY_PENDING_KEY]: pending })).pending, undefined);
  assert.throws(() => readRecoveryState(createMemoryMemento({ [LEGACY_ARMED_KEY]: a,
    [LEGACY_PENDING_KEY]: { ...pending, turnId: "other" } })), /Conflicting/);
});

test("malformed or conflicting dispatch markers cannot be treated as no dispatch", () => {
  for (const changes of [
    { dispatchPending: null }, { dispatchPending: false }, { dispatchPending: {} },
    { dispatchPending: { sentAtMs: 1, hostClaimToken: "token" } },
    { dispatchPending: { sentAtMs: Infinity } }, { resumeTurnId: "" },
    { dispatchPending: { sentAtMs: 1 }, resumeTurnId: "already-tracked" },
    { replayAttempts: -1 }, { replayAttempts: 0.5 },
  ]) {
    assert.throws(() => validateRecoveryState({ schemaVersion: 1, armed: { ...a, ...changes }, backlog: [] }), /Invalid/);
  }
});
