const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");
const fsSync = require("node:fs");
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
  const session = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ token, session, sequence: 1, pid: process.pid }));
  const base = store.read();
  assert.throws(() => store.commit(base.revision, { ...base.state, backlog: [] }), RecoveryStateConflict);
  await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ token, session, sequence: 1, pid: 2147483647 }));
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

test("delayed dead-owner observation after normal release cannot retire a live successor", async t => {
  const { dir } = await fixture(t);
  const store = new SharedRecoveryStore(dir, legacy());
  const first = store.read();
  const committed = store.commit(first.revision, first.state);
  const names = await fs.readdir(dir);
  assert.equal(names.filter(name => /^released-.*\.json$/.test(name)).length, 1);
  assert.equal(names.filter(name => name.startsWith("retired-")).length, 0);
  const lock = path.join(dir, "writer.lock");
  const old = { token: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", session: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    sequence: 1, pid: 2147483647 };
  const successor = { token: "ffffffff-ffff-4fff-8fff-ffffffffffff", session: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    sequence: 1, pid: process.pid };
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify(old));
  const original = process.kill;
  const mocked = t.mock.method(process, "kill", (pid, signal) => {
    if (pid !== old.pid) return original(pid, signal);
    const retired = path.join(dir, "retired-" + old.token);
    fsSync.renameSync(lock, retired);
    fsSync.writeFileSync(path.join(dir, "released-" + old.session + ".json"),
      JSON.stringify({ session: old.session, sequence: old.sequence }));
    fsSync.rmSync(retired, { recursive: true });
    fsSync.mkdirSync(lock);
    fsSync.writeFileSync(path.join(lock, "owner.json"), JSON.stringify(successor));
    throw Object.assign(new Error("dead process"), { code: "ESRCH" });
  });
  assert.throws(() => store.commit(committed.revision, { ...committed.state, backlog: [] }), RecoveryStateConflict);
  mocked.mock.restore();
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(lock, "owner.json"), "utf8")), successor);
  assert.equal(store.read().revision, committed.revision);
});

test("four independent processes retry revision conflicts without dropping any of 24 queued writes", async t => {
  const { dir } = await fixture(t);
  const store = new SharedRecoveryStore(dir, createMemoryMemento());
  const first = store.read();
  store.commit(first.revision, first.state);
  const modulePath = require.resolve("../dist/sharedRecoveryStore");
  const script = `
    const { SharedRecoveryStore, RecoveryStateConflict } = require(process.argv[1]);
    const s = new SharedRecoveryStore(process.argv[2], {get:()=>undefined});
    const prefix = process.argv[3];
    (async () => {
      for (let n=0; n<6; n++) {
        for (let tries=0;;tries++) {
          try {
            const a=s.read();
            const id=prefix+"-"+n;
            s.commit(a.revision, {...a.state,backlog:[...a.state.backlog,
              {threadId:id,cwd:"/workspace",armedAtMs:1000,resetAtMs:2000,reason:"usageLimitExceeded"}]});
            break;
          } catch(e) {
            if (!(e instanceof RecoveryStateConflict) || tries>=200) throw e;
            await new Promise(r=>setTimeout(r,5));
          }
        }
      }
    })().catch(e=>{console.error(e);process.exitCode=1});
  `;
  const workers = Array.from({length:4}, (_, i) => new Promise((resolve,reject) => {
    const child = spawn(process.execPath, ["-e",script,modulePath,dir,"worker"+i], {stdio:["ignore","ignore","pipe"]});
    let errors = "";
    child.stderr.on("data", data=>{errors+=data});
    child.on("error",reject);
    child.on("exit",code=>code===0?resolve():reject(new Error("child exit "+code+": "+errors)));
  }));
  const outcomes = await Promise.allSettled(workers);
  assert.deepEqual(outcomes.filter(result => result.status !== "fulfilled"), []);
  const entries = store.read().state.backlog;
  assert.equal(entries.length,24);
  assert.equal(new Set(entries.map(entry=>entry.threadId)).size,24);
});

for (const mode of ["before-commit","after-commit"]) {
  test("process crash "+mode+" preserves a complete snapshot and recovers the dead lock", async t => {
    const { dir } = await fixture(t);
    const store = new SharedRecoveryStore(dir, legacy());
    const first = store.read();
    const initial = store.commit(first.revision, first.state);
    const modulePath = require.resolve("../dist/sharedRecoveryStore");
    const script = `
      const fs=require("node:fs"); const path=require("node:path");
      const rename=fs.renameSync;
      fs.renameSync=(source,target)=>{
        if(process.argv[3]==="before-commit" && path.basename(target)==="state.json")process.exit(73);
        if(process.argv[3]==="after-commit" && path.basename(source)==="writer.lock")process.exit(73);
        return rename(source,target);
      };
      const {SharedRecoveryStore}=require(process.argv[1]);
      const s=new SharedRecoveryStore(process.argv[2],{get:()=>undefined});
      const a=s.read(); s.commit(a.revision,{...a.state,backlog:[]});
    `;
    const crashed = spawnSync(process.execPath,["-e",script,modulePath,dir,mode],{encoding:"utf8"});
    assert.equal(crashed.status,73,crashed.stderr);
    const observed = store.read();
    assert.equal(observed.state.armed.threadId,A);
    assert.equal(observed.state.backlog.length,mode==="before-commit"?1:0);
    if(mode==="before-commit")assert.equal(observed.revision,initial.revision);
    const recovered = store.commit(observed.revision,{...observed.state,backlog:[record(C)]});
    assert.equal(store.read().revision,recovered.revision);
    assert.deepEqual(store.read().state.backlog.map(item=>item.threadId),[C]);
    assert.ok(!(await fs.readdir(dir)).includes("writer.lock"));
    assert.ok(!(await fs.readdir(path.join(dir,"data"))).some(name=>name.endsWith(".tmp")));
  });
}

test("two window controllers recover different queued conversations using shared files and real dispatch fences", async t => {
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  const { root, dir } = await fixture(t);
  const globalStoragePath = path.join(root, "global");
  const failed = id => ({ id: "failed-" + id, status: "failed", error: { codexErrorInfo: "usageLimitExceeded" },
    itemsView: "full", items: [], startedAt: null, completedAt: null });
  const turns = new Map([[A, [failed(A)]], [B, [failed(B)]]]);
  const deliveries = [];
  const windows = [];
  const request = (method, params) => {
    if (method === "account/rateLimits/read") return { ordinaryUsageAllowed: true,
      rateLimits: { primary: { usedPercent: 1, resetsAt: NOW / 1000 + 3600, windowDurationMins: 300 }, secondary: null, rateLimitReachedType: null } };
    if (method === "thread/list") return { data: [A, B].map(id => ({ id, cwd: "/workspace", preview: "task",
      updatedAt: now / 1000, recencyAt: null, source: "vscode", status: { type: "inactive" } })), nextCursor: null };
    if (method === "thread/turns/list") return { data: turns.get(params.threadId), nextCursor: null };
    throw new Error("Unexpected " + method);
  };
  function make(id) {
    const h = createControllerHarness({ workspaceStoragePath: root, workspaceState: legacy(),
      realCoordination: true, globalStoragePath, request });
    windows.push(h);
    h.vscode.window.tabGroups = { all: [{ tabs: [{ input: new h.vscode.TabInputCustom(id) }] }] };
    h.controller.sendThroughOfficialUi = async (target, _prompt, _prefix, guard, _overrides, existingOnly) => {
      assert.equal(target, id);
      assert.equal(existingOnly, true);
      await guard();
      deliveries.push(target);
      turns.get(target).unshift({ id: "completed-" + target, status: "completed", error: null, startedAt: now / 1000 });
      return true;
    };
    h.controller.waitForNewTurn = async () => undefined;
    h.controller.observeTrackedResumeAttempt = async () => {};
    return h;
  }
  const one = make(A), two = make(B);
  try {
    const store = new SharedRecoveryStore(dir, legacy());
    await two.tick();
    assert.equal(store.read().state.armed.threadId, A);
    assert.deepEqual(deliveries, []);
    now += 10000;
    await two.tick();
    assert.deepEqual(deliveries, [B]);
    assert.equal(store.read().state.armed.threadId, B);
    assert.ok(store.read().state.armed.dispatchPending);
    // The other window can verify the exact already-issued Turn, but never send B.
    await one.tick();
    assert.equal(store.read().state.armed, undefined);
    assert.deepEqual(store.read().state.backlog.map(item => item.threadId), [A]);
    await one.tick();
    assert.deepEqual(deliveries, [B]);
    now += 10000;
    await one.tick();
    assert.deepEqual(deliveries, [B, A]);
    await two.tick();
    assert.equal(store.read().state.armed, undefined);
    assert.deepEqual(store.read().state.backlog, []);
    const reopened = make(A);
    await reopened.tick();
    assert.deepEqual(deliveries, [B, A], "restart must not resurrect migrated records");
    // A second interruption on the same conversation is a distinct dispatch identity.
    now += 60000;
    turns.get(A).unshift({ ...failed(A), id: "second-quota-" + A });
    await reopened.tick();
    // With quota already available there is no exhausted-window reset
    // timestamp; discovery records the exact pending interruption first.
    assert.equal(store.read().state.pending.turnId, "second-quota-" + A, reopened.logs.join("\n"));
    await reopened.tick();
    assert.equal(store.read().state.armed.interruptedTurnId, "second-quota-" + A, reopened.logs.join("\n"));
    assert.deepEqual(deliveries, [B, A]);
    now += 10000;
    await reopened.tick();
    assert.deepEqual(deliveries, [B, A, A]);
    assert.equal((await fs.readdir(path.join(globalStoragePath, "work-resume-dispatches"))).length, 3);
  } finally {
    for (const h of windows) { await h.controller.recovery.clear().catch(() => {}); h.dispose(); }
  }
});

test("transient Windows sharing violations during release retry without losing the committed revision", async t => {
  const { dir } = await fixture(t);
  const store = new SharedRecoveryStore(dir, legacy());
  const initial = store.read();
  const rename = fsSync.renameSync;
  let failures = 0;
  const mock = t.mock.method(fsSync, "renameSync", (from, to) => {
    if (path.basename(from) === "writer.lock" && failures < 2) {
      failures++;
      throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
    }
    return rename(from, to);
  });
  const committed = store.commit(initial.revision, { ...initial.state, backlog: [] });
  mock.mock.restore();
  assert.equal(failures, 2);
  assert.equal(store.read().revision, committed.revision);
  assert.ok(!(await fs.readdir(dir)).includes("writer.lock"));
});

test("persistent lock release denial reports uncertainty and retains the committed snapshot and lock", async t => {
  const { dir } = await fixture(t);
  const store = new SharedRecoveryStore(dir, legacy());
  const initial = store.read();
  const rename = fsSync.renameSync;
  let failures = 0;
  const mock = t.mock.method(fsSync, "renameSync", (from, to) => {
    if (path.basename(from) === "writer.lock") {
      failures++;
      throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
    }
    return rename(from, to);
  });
  assert.throws(() => store.commit(initial.revision, { ...initial.state, backlog: [] }), /snapshot may already be committed/);
  mock.mock.restore();
  assert.equal(failures, 8);
  const observed = store.read();
  assert.notEqual(observed.revision, initial.revision);
  assert.deepEqual(observed.state.backlog, []);
  assert.ok((await fs.readdir(dir)).includes("writer.lock"));
  assert.throws(() => store.commit(observed.revision, initial.state), RecoveryStateConflict);
});
