const assert = require("node:assert/strict");
const test = require("node:test");
const { createControllerHarness, createMemoryMemento, readRecoverySlot } = require("./helpers/controllerHarness.js");
const {
  RECOVERY_BACKLOG_KEY, enqueueRecovery, readRecoveryBacklog,
  recoveryQueueSummary, selectNextRecovery,
} = require("../dist/recoveryQueue.js");

const A = "00000000-0000-4000-8000-000000000001";
const B = "00000000-0000-4000-8000-000000000002";
const C = "00000000-0000-4000-8000-000000000003";
const NOW = 1_900_000_000_000;
const ARMED_KEY = "codexAutoResume.armed";

function recovery(threadId, changes = {}) {
  return {
    threadId, cwd: "/workspace", armedAtMs: NOW - 60_000,
    resetAtMs: NOW + 3600_000, reason: "usageLimitExceeded",
    interruptedTurnId: `failed-${threadId}`,
    ...changes,
  };
}
function plan(action) {
  return { action, reason: action === "continue" ? "recorded_execution_after_input" : "user_only_input_requires_review",
    fingerprint: "sha256:test", inputs: [] };
}
function rateLimits(available = false) {
  return {
    ordinaryUsageAllowed: available,
    rateLimits: {
      primary: { usedPercent: available ? 1 : 100, resetsAt: NOW / 1000 + 3600, windowDurationMins: 300 },
      secondary: null, rateLimitReachedType: null,
    },
  };
}
function failedTurn(id) {
  return {
    id: `failed-${id}`, status: "failed", itemsView: "full", items: [],
    error: { codexErrorInfo: "usageLimitExceeded", message: "quota", additionalDetails: null },
    startedAt: null, completedAt: null,
  };
}
function attachWindowTabs(h, ids) {
  // The constructor is defined in the VS Code mock before controller import;
  // TypeScript's CommonJS namespace wrapper captures exported properties.
  h.vscode.window.tabGroups = { all: [{ tabs: ids.map(id => ({ input: new h.vscode.TabInputCustom(id) })) }] };
}
function harness(t, options = {}) {
  const shared = options.workspaceState ?? createMemoryMemento({
    [ARMED_KEY]: options.active ?? recovery(A, { recoveryPlan: plan("continue") }),
    ...(options.backlog ? { [RECOVERY_BACKLOG_KEY]: options.backlog } : {}),
  });
  const h = createControllerHarness({
    workspaceState: shared,
    send: options.send,
    quickPickIndex: options.quickPickIndex,
    request(method, params) {
      if (method === "account/rateLimits/read") return rateLimits(false);
      if (method === "thread/list") return { data: [A, B, C].map((id, i) => ({
        id, cwd: "/workspace", preview: "task", updatedAt: NOW / 1000 - i,
        recencyAt: null, source: "vscode", status: { type: "inactive" },
      })), nextCursor: null };
      if (method === "thread/turns/list") return { data: [failedTurn(params.threadId)], nextCursor: null };
      throw new Error("unexpected method " + method);
    },
  });
  attachWindowTabs(h, options.windowTabs ?? [A, B, C]);
  h.controller.waitForNewTurn = async () => undefined;
  h.controller.observeTrackedResumeAttempt = async () => {};
  t.after(() => h.dispose());
  return h;
}

test("backlog validates every persisted record, rejects duplicates and preserves FIFO", () => {
  const a = recovery(A), b = recovery(B);
  assert.deepEqual(readRecoveryBacklog(undefined), []);
  assert.throws(() => readRecoveryBacklog([{ threadId: B }]), /Invalid/);
  assert.throws(() => readRecoveryBacklog([a, a]), /duplicate/);
  assert.deepEqual(enqueueRecovery([a], a), [a]);
  assert.deepEqual(enqueueRecovery([a], b, B), [a]);
  assert.deepEqual(enqueueRecovery([a], b), [a, b]);
  assert.equal(selectNextRecovery([a, b], true).selected.threadId, A);
});

test("a review-blocked record is skipped, but a pending dispatch is never skipped", () => {
  const a = recovery(A, { recoveryPlan: plan("needs_review") });
  const b = recovery(B, { recoveryPlan: plan("continue") });
  assert.equal(selectNextRecovery([a, b], true).selected.threadId, B);
  assert.equal(selectNextRecovery([a], true), undefined);
  const pending = recovery(A, { ...a, dispatchPending: { beforeTurnId: "old", sentAtMs: NOW } });
  assert.equal(selectNextRecovery([pending, b], true).selected.threadId, A);
  assert.deepEqual(recoveryQueueSummary(a, [b]), { total: 2, requiresReview: 1, verifying: 0, ready: 1 });
});

test("one window discovers all its visible quota-failed conversations without replacing existing Armed", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t);
  await h.tick();
  const backlog = readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY);
  assert.ok(backlog, h.logs.join("\n"));
  assert.deepEqual(backlog.map(item => item.threadId), [B, C]);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, A);
  assert.ok(backlog.every(item => item.recoveryPlan));
  assert.equal(h.sends.length, 0);
  await h.tick();
  assert.deepEqual(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY).map(item => item.threadId), [B, C]);
});

test("same workspace conversations from other windows are never automatically queued", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { windowTabs: [A, B] });
  await h.tick();
  assert.ok(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY), h.logs.join("\n"));
  assert.deepEqual(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY).map(item => item.threadId), [B]);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, A);
  assert.equal(h.sends.length, 0);
});

test("a reviewed-out active conversation yields to another ready saved conversation", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, {
    active: recovery(A, { recoveryPlan: plan("needs_review") }),
    backlog: [recovery(B, { recoveryPlan: plan("needs_review") }),
      recovery(C, { recoveryPlan: plan("continue") })],
  });
  await h.tick();
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, C, h.logs.join("\n"));
  const backlog = readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY);
  assert.deepEqual(backlog.map(item => item.threadId), [B, A]);
  assert.equal(h.sends.length, 0);
});

test("a backlog survives controller recreation and restores the exact input decision", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const state = createMemoryMemento({
    [ARMED_KEY]: recovery(A, { recoveryPlan: plan("needs_review") }),
    [RECOVERY_BACKLOG_KEY]: [recovery(B, { recoveryPlan: plan("continue"), replayAttempts: 1 })],
  });
  const first = harness(t, { workspaceState: state, windowTabs: [A] });
  await first.tick();
  assert.equal(readRecoverySlot(state, RECOVERY_BACKLOG_KEY)[0].replayAttempts, 1);
  first.dispose();
  const second = harness(t, { workspaceState: state, windowTabs: [A, B] });
  await second.tick();
  assert.equal(readRecoverySlot(state, ARMED_KEY).threadId, B, second.logs.join("\n"));
  assert.equal(readRecoverySlot(state, ARMED_KEY).replayAttempts, 1);
  assert.equal(readRecoverySlot(state, RECOVERY_BACKLOG_KEY)[0].threadId, A);
});

test("a corrupt backlog fails closed and does not send any continuation", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const state = createMemoryMemento({ [RECOVERY_BACKLOG_KEY]: [{ threadId: B }] });
  const h = harness(t, { workspaceState: state });
  await h.tick();
  assert.equal(h.sends.length, 0);
  assert.equal(readRecoverySlot(state, RECOVERY_BACKLOG_KEY).length, 1);
  assert.ok(h.logs.some(line => /Invalid.*recovery record/.test(line)));
});

test("definitive no-owner defers one conversation without losing its saved input or blocking another", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, {
    active: recovery(A),
    backlog: [recovery(B)],
    windowTabs: [A, B],
    send: async () => false,
  });
  await h.controller.ensureClient();
  await h.controller.tryAutomaticResume(readRecoverySlot(h.context.workspaceState, ARMED_KEY));
  assert.equal(h.sends.length, 1);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY), undefined);
  assert.deepEqual(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY).map(entry => entry.threadId), [B, A]);
  assert.equal(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY)[1].dispatchPending, undefined);
  await h.tick();
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, B);
  assert.deepEqual(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY).map(entry => entry.threadId), [A]);
  assert.equal(h.sends.length, 1, "new target must independently confirm available quota");
});

test("another window cannot dispatch an active multi-session target absent from its local editors", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, {
    active: recovery(A, { recoveryPlan: plan("continue") }),
    backlog: [recovery(B)],
    windowTabs: [B],
  });
  await h.tick();
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, A);
  assert.equal(h.sends.length, 0);
  assert.ok(h.logs.every(line => !line.includes("confirmed quota recovery for " + A)));
});

test("Review explicitly selects a queued conversation without losing the outgoing active record", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, {
    active: recovery(A, { recoveryPlan: plan("needs_review") }),
    backlog: [recovery(B, { recoveryPlan: plan("needs_review") })],
    windowTabs: [A, B],
    quickPickIndex: 1,
  });
  assert.equal(await h.controller.selectRecoveryForReview(), true);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, B);
  assert.deepEqual(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY).map(item => item.threadId), [A]);
  assert.equal(h.sends.length, 0);
  assert.ok(h.vscode.messages.some(entry => entry.type === "quick-pick" && entry.message === B));
});

test("Review cannot switch from an ambiguous in-flight continuation", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, {
    active: recovery(A, {
      dispatchPending: { beforeTurnId: `failed-${A}`, sentAtMs: NOW },
    }),
    backlog: [recovery(B)],
    windowTabs: [A, B],
  });
  assert.equal(await h.controller.selectRecoveryForReview(), false);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, A);
  assert.equal(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY)[0].threadId, B);
  assert.equal(h.sends.length, 0);
});

test("a queued window-scoped conversation cannot dispatch after its tab moves out of the window", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, {
    active: recovery(B, { windowScoped: true }),
    windowTabs: [A],
  });
  await h.controller.ensureClient();
  await h.controller.tryAutomaticResume(readRecoverySlot(h.context.workspaceState, ARMED_KEY));
  assert.equal(h.sends.length, 0);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, B);
  assert.ok(h.logs.some(line => line.includes("no longer open here")));
});

test("a collected multi-session candidate records its window-scoped dispatch guard", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { windowTabs: [A, B] });
  await h.tick();
  const entry = readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY)[0];
  assert.equal(entry.threadId, B);
  assert.equal(entry.windowScoped, true);
});

test("legacy single-target recovery still arms quota-failed sidebar-only work when no editor tabs exist", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, {
    workspaceState: createMemoryMemento(),
    windowTabs: [],
  });
  await h.tick();
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, A);
  assert.equal(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY), undefined);
  assert.equal(h.sends.length, 0);
});

test("an open editor in this window is selected even when a foreign conversation updated more recently", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, {
    workspaceState: createMemoryMemento(),
    windowTabs: [B],
  });
  await h.tick();
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY)?.threadId, B);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).windowScoped, true);
  assert.equal(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY), undefined);
  assert.equal(h.sends.length, 0);
});

test("promotion of the last legacy backlog entry preserves window scope after its tab closes", async t => {
  t.mock.method(Date, "now", () => NOW);
  const state = createMemoryMemento({ [RECOVERY_BACKLOG_KEY]: [recovery(B)] });
  const h = harness(t, { workspaceState: state, windowTabs: [B] });
  await h.tick();
  assert.equal(readRecoverySlot(state, RECOVERY_BACKLOG_KEY), undefined);
  assert.equal(readRecoverySlot(state, ARMED_KEY).windowScoped, true);
  attachWindowTabs(h, []);
  h.setRequestHandler((method) => {
    if (method === "account/rateLimits/read") return rateLimits(true);
    throw new Error("Closed scoped thread must not read or dispatch");
  });
  await h.tick();
  await h.tick();
  assert.equal(h.sends.length, 0);
  assert.equal(readRecoverySlot(state, ARMED_KEY).threadId, B);
  assert.equal(await h.controller.selectRecoveryForReview(), false);
});

test("a scoped active conversation moved during the final RPC cannot reach startTurn", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, {
    active: recovery(A, { windowScoped: true }),
    windowTabs: [A],
  });
  let reads = 0;
  let startCalls = 0;
  h.controller.latestTurn = async () => {
    if (++reads === 2) attachWindowTabs(h, []);
    return failedTurn(A);
  };
  h.controller.sendThroughOfficialUi = async (_threadId, _prompt, _prefix, beforeStart) => {
    await beforeStart();
    startCalls++;
    return true;
  };
  await h.controller.ensureClient();
  await h.controller.tryAutomaticResume(readRecoverySlot(h.context.workspaceState, ARMED_KEY));
  assert.equal(reads, 2);
  assert.equal(startCalls, 0);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).dispatchPending, undefined);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).windowScoped, true);
  assert.ok(h.logs.some(line => line.includes("moved or closed during final input verification")));
});

test("a newly discovered editor-backed pending interruption retains scope without a reset timestamp", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { workspaceState: createMemoryMemento(), windowTabs: [B] });
  h.setRequestHandler((method, params) => {
    if (method === "account/rateLimits/read") return { ordinaryUsageAllowed: false,
      rateLimits: { primary: null, secondary: null, rateLimitReachedType: "workspace_member_credits_depleted" } };
    if (method === "thread/list") return { data: [{ id: B, cwd: "/workspace", preview: "task",
      updatedAt: NOW / 1000, recencyAt: null, source: "vscode", status: { type: "inactive" } }], nextCursor: null };
    if (method === "thread/turns/list") return { data: [failedTurn(params.threadId)], nextCursor: null };
    throw new Error("Unexpected " + method);
  });
  await h.tick();
  const candidate = readRecoverySlot(h.context.workspaceState, "codexAutoResume.pendingQuotaCandidate");
  assert.equal(candidate?.threadId, B);
  assert.equal(candidate?.windowScoped, true);
  attachWindowTabs(h, []);
  await h.tick();
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY), undefined);
  assert.equal(readRecoverySlot(h.context.workspaceState, "codexAutoResume.pendingQuotaCandidate")?.windowScoped, true);
});

function configureEnrollment(h, id = B, mount = true, confirmation = "Open and Enroll") {
  h.vscode.window.showInputBox = async () => id;
  h.vscode.window.showWarningMessage = async () => confirmation;
  const original = h.vscode.commands.executeCommand;
  h.vscode.commands.executeCommand = async (command, ...args) => {
    await original(command, ...args);
    if (mount && command === "vscode.openWith") attachWindowTabs(h, [B, C]);
  };
}

test("explicit sidebar enrollment opens only the requested editor and queues only that exact quota failure", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { windowTabs: [] });
  configureEnrollment(h);
  await h.controller.enrollRecoveryConversation();
  const entries = readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY);
  assert.deepEqual(entries.map(entry => entry.threadId), [B]);
  assert.equal(entries[0].windowScoped, true);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, A);
  assert.equal(h.sends.length, 0);
  assert.equal(h.vscode.executedCommands.length, 1);
  assert.equal(h.vscode.executedCommands[0].command, "vscode.openWith");
  assert.equal(h.vscode.executedCommands[0].args[0].path, "/local/" + B);
});

test("explicit enrollment cannot substitute another conversation if exact editor mount is unavailable", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { windowTabs: [C] });
  configureEnrollment(h, B, false);
  await h.controller.enrollRecoveryConversation();
  assert.equal(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY), undefined);
  assert.equal(h.requests.length, 0);
  assert.equal(h.sends.length, 0);
});

test("enrollment cancellation or malformed ID performs no mount or recovery RPC", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { windowTabs: [] });
  configureEnrollment(h, B, true, undefined);
  h.vscode.window.showWarningMessage = async () => undefined;
  await h.controller.enrollRecoveryConversation();
  configureEnrollment(h, "not-a-uuid");
  await h.controller.enrollRecoveryConversation();
  assert.equal(h.vscode.executedCommands.length, 0);
  assert.equal(h.requests.length, 0);
  assert.equal(h.sends.length, 0);
});

test("enrollment never creates a duplicate backlog record for the exact pending interruption", async t => {
  t.mock.method(Date, "now", () => NOW);
  const pendingKey = "codexAutoResume.pendingQuotaCandidate";
  const pending = { threadId: B, cwd: "/workspace", turnId: "failed-" + B,
    observedAtMs: NOW, reason: "usageLimitExceeded" };
  const state = createMemoryMemento({ [pendingKey]: pending });
  const h = harness(t, { workspaceState: state, windowTabs: [] });
  configureEnrollment(h);
  await h.controller.enrollRecoveryConversation();
  assert.deepEqual(readRecoverySlot(state, pendingKey), { ...pending, windowScoped: true });
  assert.equal(readRecoverySlot(state, RECOVERY_BACKLOG_KEY), undefined);
  assert.equal(h.sends.length, 0);
});

const { RECOVERY_STATE_KEY, readRecoveryState } = require("../dist/recoveryState");

test("review promotion commits active and backlog together in one snapshot write", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { active: recovery(A, { recoveryPlan: plan("needs_review") }),
    backlog: [recovery(B)], windowTabs: [A, B], quickPickIndex: 1 });
  const storage = h.context.workspaceState;
  assert.equal(await h.controller.selectRecoveryForReview(), true);
  const writes = storage.updates.filter(update => update.key === RECOVERY_STATE_KEY);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].value.armed.threadId, B);
  assert.deepEqual(writes[0].value.backlog.map(entry => entry.threadId), [A]);
  assert.equal(storage.get(ARMED_KEY).threadId, A, "legacy source remains untouched");
});

test("failed atomic promotion preserves both records and blocks subsequent sends before reload", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { active: recovery(A, { recoveryPlan: plan("needs_review") }),
    backlog: [recovery(B)], windowTabs: [A, B], quickPickIndex: 1 });
  const storage = h.context.workspaceState;
  const update = storage.update.bind(storage);
  const mock = t.mock.method(storage, "update", async (key, value) => {
    if (key === RECOVERY_STATE_KEY) throw new Error("disk write rejected");
    return update(key, value);
  });
  await assert.rejects(h.controller.selectRecoveryForReview(), /disk write rejected/);
  assert.equal(readRecoveryState(storage).armed.threadId, A);
  assert.deepEqual(readRecoveryState(storage).backlog.map(entry => entry.threadId), [B]);
  assert.equal(h.controller.canMonitor(), false);
  mock.mock.restore();
  await h.tick();
  assert.equal(h.sends.length, 0);
});

test("rejected write after cache mutation is uncertain and cannot authorize dispatch", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { active: recovery(A, { recoveryPlan: plan("needs_review") }),
    backlog: [recovery(B)], windowTabs: [A, B], quickPickIndex: 1 });
  const storage = h.context.workspaceState;
  const update = storage.update.bind(storage);
  const mock = t.mock.method(storage, "update", async (key, value) => {
    await update(key, value);
    if (key === RECOVERY_STATE_KEY) throw new Error("uncertain acknowledgement");
  });
  await assert.rejects(h.controller.selectRecoveryForReview(), /uncertain acknowledgement/);
  assert.equal(storage.get(RECOVERY_STATE_KEY).armed.threadId, B);
  assert.equal(h.controller.canMonitor(), false);
  mock.mock.restore();
  await h.tick();
  assert.equal(h.sends.length, 0);
});

test("review rejects a stale selection if recovery changed while picker was open", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { active: recovery(A), backlog: [recovery(B)], windowTabs: [A, B] });
  const storage = h.context.workspaceState;
  h.vscode.window.showQuickPick = async items => {
    const state = readRecoveryState(storage);
    await storage.update(RECOVERY_STATE_KEY, { ...state, armed: { ...state.armed, dispatchPending: { beforeTurnId: "old", sentAtMs: NOW } } });
    return items.find(item => item.threadId === B);
  };
  assert.equal(await h.controller.selectRecoveryForReview(), false);
  assert.equal(readRecoveryState(storage).armed.threadId, A);
  assert.ok(readRecoveryState(storage).armed.dispatchPending);
  assert.deepEqual(readRecoveryState(storage).backlog.map(item => item.threadId), [B]);
});

test("a review-only backlog does not rediscover its conversation into the active slot", async t => {
  t.mock.method(Date, "now", () => NOW);
  const state = createMemoryMemento({ [RECOVERY_BACKLOG_KEY]: [recovery(B, { recoveryPlan: plan("needs_review") })] });
  const h = harness(t, { workspaceState: state, windowTabs: [B] });
  await h.tick();
  assert.equal(readRecoveryState(state).armed, undefined);
  assert.deepEqual(readRecoveryState(state).backlog.map(entry => entry.threadId), [B]);
  assert.equal(readRecoveryState(state).pending, undefined);
  assert.ok(!h.logs.some(line => line.includes("tick failed")));
  assert.equal(h.sends.length, 0);
});

test("a closed active editor yields only after two fresh quota reads for another visible conversation", async t => {
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  const h = harness(t, { active: recovery(A, { windowScoped: true }),
    backlog: [recovery(B, { windowScoped: true })], windowTabs: [B] });
  h.setRequestHandler((method, params) => {
    if (method === "account/rateLimits/read") return rateLimits(true);
    if (method === "thread/turns/list") return { data: [failedTurn(params.threadId)], nextCursor: null };
    if (method === "thread/list") return { data: [], nextCursor: null };
    throw new Error("Unexpected " + method);
  });
  await h.tick();
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, A);
  assert.equal(h.sends.length, 0);
  now += 9_999;
  await h.tick();
  assert.equal(h.sends.length, 0);
  now++;
  await h.tick();
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].threadId, B);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, B);
  assert.deepEqual(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY), [recovery(A, { windowScoped: true })]);
});

test("a closed tracked editor can be reconciled without dispatch or remount", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { active: recovery(A, { windowScoped: true, resumeTurnId: "accepted-a" }),
    backlog: [recovery(B, { windowScoped: true })], windowTabs: [B] });
  h.setRequestHandler((method, params) => {
    if (method === "account/rateLimits/read") return rateLimits(false);
    if (method === "thread/list") return { data: [], nextCursor: null };
    if (method === "thread/turns/list" && params.threadId === A)
      return { data: [{ id: "accepted-a", status: "completed", error: null }], nextCursor: null };
    throw new Error("Unexpected " + method);
  });
  await h.tick();
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY), undefined);
  assert.equal(readRecoverySlot(h.context.workspaceState, RECOVERY_BACKLOG_KEY)[0].threadId, B);
  assert.equal(h.sends.length, 0);
  assert.equal(h.vscode.executedCommands.length, 0);
});

test("a window-scoped automatic recovery uses only an existing owner and never remounts a missing editor", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { active: recovery(A, { windowScoped: true }), windowTabs: [A], send: async () => false });
  await h.controller.ensureClient();
  await h.controller.tryAutomaticResume(readRecoverySlot(h.context.workspaceState, ARMED_KEY));
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].transport, "existing-owner");
  assert.equal(h.vscode.executedCommands.length, 0);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).dispatchPending, undefined);
});

test("a legacy Armed record with a different visible editor cannot fall back to cwd ownership", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { active: recovery(A), windowTabs: [B] });
  await h.controller.ensureClient();
  await h.controller.tryAutomaticResume(readRecoverySlot(h.context.workspaceState, ARMED_KEY));
  assert.equal(h.sends.length, 0);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).threadId, A);
});

test("a legacy record pins its matching editor before a history await; closing the tab cannot restore fallback", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = harness(t, { active: recovery(A), windowTabs: [A] });
  await h.controller.ensureClient();
  h.controller.latestTurn = async () => {
    attachWindowTabs(h, []);
    return failedTurn(A);
  };
  await h.controller.tryAutomaticResume(readRecoverySlot(h.context.workspaceState, ARMED_KEY));
  assert.equal(h.sends.length, 0);
  assert.equal(readRecoverySlot(h.context.workspaceState, ARMED_KEY).windowScoped, true);
});
