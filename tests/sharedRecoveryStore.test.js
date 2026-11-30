const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { SharedRecoveryStore, RecoveryStateConflict } = require("../dist/sharedRecoveryStore");
const { createMemoryMemento, createControllerHarness } = require("./helpers/controllerHarness");
const { LEGACY_ARMED_KEY, RECOVERY_STATE_KEY } = require("../dist/recoveryState");
const { RECOVERY_BACKLOG_KEY } = require("../dist/recoveryQueue");
const A = "00000000-0000-4000-8000-000000000001";
const B = "00000000-0000-4000-8000-000000000002";
const C = "00000000-0000-4000-8000-000000000003";
const NOW = 1_900_000_000_000;
const record = threadId => ({ threadId, cwd: "/workspace", armedAtMs: NOW - 1000,
  resetAtMs: NOW + 60000, interruptedTurnId: "failed-" + threadId, reason: "usageLimitExceeded", windowScoped: true });
const legacy = () => createMemoryMemento({ [LEGACY_ARMED_KEY]: record(A), [RECOVERY_BACKLOG_KEY]: [record(B)] });
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-shared-state-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, dir: path.join(root, "recovery-state.v2") };
}

test("independent Memento caches share one authoritative revision and stale CAS cannot overwrite it", async t => {
  const { dir } = await fixture(t);
  const one = new SharedRecoveryStore(dir, legacy());
  const two = new SharedRecoveryStore(dir, legacy());
  const first = one.read(), stale = two.read();
  const saved = one.commit(first.revision, { ...first.state, backlog: [record(B), record(C)] });
  assert.throws(() => two.commit(stale.revision, { ...stale.state, armed: record(B), backlog: [] }), RecoveryStateConflict);
  assert.equal(two.read().revision, saved.revision);
  assert.deepEqual(two.read().state.backlog.map(x => x.threadId), [B, C]);
  const restarted = new SharedRecoveryStore(dir, legacy());
  assert.deepEqual(restarted.read().state, saved.state);
  const empty = restarted.commit(saved.revision, { schemaVersion: 1, backlog: [] });
  assert.equal(new SharedRecoveryStore(dir, legacy()).read().revision, empty.revision);
  assert.equal(new SharedRecoveryStore(dir, legacy()).read().state.armed, undefined);
});

test("conflicting migration caches, corrupt committed state and invalid ancestors fail closed", async t => {
  const { dir, root } = await fixture(t);
  const one = new SharedRecoveryStore(dir, legacy());
  const first = one.read();
  one.commit(first.revision, first.state);
  const other = new SharedRecoveryStore(dir, createMemoryMemento({ [LEGACY_ARMED_KEY]: record(C) }));
  assert.throws(() => other.read(), /Conflicting legacy/);
  await fs.writeFile(path.join(dir, "data", "state.json"), "{");
  assert.throws(() => new SharedRecoveryStore(dir, legacy()).read());
  await fs.writeFile(path.join(root, "not-dir"), "invalid");
  assert.throws(() => new SharedRecoveryStore(path.join(root, "not-dir", "child"), legacy()).read());
});

test("a live writer is never evicted and dead writer is safely retired", async t => {
  const { dir } = await fixture(t);
  const store = new SharedRecoveryStore(dir, legacy());
  const first = store.read();
  store.commit(first.revision, first.state);
  const lock = path.join(dir, "writer.lock");
  const token = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ token, pid: process.pid }));
  const base = store.read();
  assert.throws(() => store.commit(base.revision, { ...base.state, backlog: [] }), RecoveryStateConflict);
  await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ token, pid: 2147483647 }));
  const next = store.commit(base.revision, { ...base.state, backlog: [] });
  assert.equal(store.read().revision, next.revision);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, "retired-" + token, "owner.json"), "utf8")).token, token);
  assert.ok(!(await fs.readdir(dir)).includes("writer.lock"));
});

test("a second Node process commits and a stale writer cannot resurrect the previous generation", async t => {
  const { dir } = await fixture(t);
  const store = new SharedRecoveryStore(dir, legacy());
  const first = store.read();
  const current = store.commit(first.revision, first.state);
  const modulePath = require.resolve("../dist/sharedRecoveryStore");
  const script = "const {SharedRecoveryStore}=require(process.argv[1]);const s=new SharedRecoveryStore(process.argv[2],{get:()=>undefined});const a=s.read();s.commit(a.revision,{schemaVersion:1,backlog:[]});";
  const result = spawnSync(process.execPath, ["-e", script, modulePath, dir], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => store.commit(current.revision, current.state), RecoveryStateConflict);
  assert.deepEqual(store.read().state.backlog, []);
  assert.equal(store.read().state.armed, undefined);
});

function harness(t, root, options = {}) {
  const h = createControllerHarness({
    workspaceStoragePath: root, workspaceState: options.workspaceState ?? legacy(),
    request: options.request ?? ((method, params) => {
      if (method === "account/rateLimits/read") return { ordinaryUsageAllowed: false,
        rateLimits: { primary: { usedPercent: 100, resetsAt: NOW / 1000 + 3600, windowDurationMins: 300 }, secondary: null, rateLimitReachedType: null } };
      if (method === "thread/list") return { data: [], nextCursor: null };
      if (method === "thread/turns/list") return { data: [{ id: "failed-" + params.threadId, status: "failed",
        error: { codexErrorInfo: "usageLimitExceeded" }, items: [], itemsView: "full" }], nextCursor: null };
      throw new Error("Unexpected " + method);
    }),
  });
  h.vscode.window.tabGroups = { all: [{ tabs: (options.tabs ?? [A, B]).map(id => ({ input: new h.vscode.TabInputCustom(id) })) }] };
  h.controller.waitForNewTurn = async () => undefined;
  h.controller.observeTrackedResumeAttempt = async () => {};
  t.after(h.dispose);
  return h;
}

test("a cross-window update during Review rejects stale selection and preserves the new queue", async t => {
  t.mock.method(Date, "now", () => NOW);
  const { root, dir } = await fixture(t);
  const h = harness(t, root);
  const store = new SharedRecoveryStore(dir, legacy());
  const initial = store.read();
  store.commit(initial.revision, initial.state);
  h.vscode.window.showQuickPick = async items => {
    const fresh = store.read();
    store.commit(fresh.revision, { ...fresh.state, backlog: [...fresh.state.backlog, record(C)] });
    return items.find(item => item.threadId === B);
  };
  await assert.rejects(h.controller.selectRecoveryForReview(), RecoveryStateConflict);
  assert.equal(store.read().state.armed.threadId, A);
  assert.deepEqual(store.read().state.backlog.map(x => x.threadId), [B, C]);
  assert.equal(h.sends.length, 0);
});

test("a revision change during final preflight prevents startTurn and keeps the newer state", async t => {
  t.mock.method(Date, "now", () => NOW);
  const { root, dir } = await fixture(t);
  const h = harness(t, root);
  const store = new SharedRecoveryStore(dir, legacy());
  const initial = store.read();
  store.commit(initial.revision, initial.state);
  let reads = 0, starts = 0;
  h.controller.latestTurn = async () => {
    if (++reads === 2) {
      const fresh = store.read();
      store.commit(fresh.revision, { ...fresh.state, backlog: [...fresh.state.backlog, record(C)] });
    }
    return { id: "failed-" + A, status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } };
  };
  h.controller.sendThroughOfficialUi = async (_id, _prompt, _prefix, guard) => { await guard(); starts++; return true; };
  await h.controller.ensureClient();
  await assert.rejects(h.controller.tryAutomaticResume(store.read().state.armed), RecoveryStateConflict);
  assert.equal(starts, 0);
  assert.deepEqual(store.read().state.backlog.map(x => x.threadId), [B, C]);
  assert.ok(store.read().state.armed.dispatchPending);
});

test("a committed workspace snapshot is not overwritten by a second controller's old Memento", async t => {
  t.mock.method(Date, "now", () => NOW);
  const { root, dir } = await fixture(t);
  const first = harness(t, root);
  const other = harness(t, root, { tabs: [B] });
  first.vscode.window.showQuickPick = async items => items.find(item => item.threadId === B);
  assert.equal(await first.controller.selectRecoveryForReview(), true);
  const store = new SharedRecoveryStore(dir, legacy());
  assert.equal(other.controller.armed().threadId, B);
  assert.equal(other.context.workspaceState.get(LEGACY_ARMED_KEY).threadId, A);
  await other.tick();
  assert.equal(store.read().state.armed.threadId, B);
  assert.equal(first.sends.length + other.sends.length, 0);
});
