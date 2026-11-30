const assert = require("node:assert/strict");
const test = require("node:test");
const { createControllerHarness, createMemoryMemento, readRecoverySlot } = require("./helpers/controllerHarness");

const NOW = 1_900_000_000_000;
const OUTSIDE = "00000000-0000-4000-8000-000000000001";
const TARGET = "00000000-0000-4000-8000-000000000002";
const ARMED = "codexAutoResume.armed";

function quota(blocked = true) {
  return { ordinaryUsageAllowed: !blocked, rateLimits: {
    limitId: null, limitName: null,
    primary: { usedPercent: blocked ? 100 : 0, windowDurationMins: 300, resetsAt: (NOW + 3600000) / 1000 },
    secondary: null, rateLimitReachedType: blocked ? "workspace_member_credits_depleted" : null,
  } };
}

function thread(id, updatedAt, cwd = "/workspace") {
  return { id, cwd, updatedAt, source: { category: "remote" },
    status: { type: "inactive" }, preview: "SECRET_THREAD_PREVIEW" };
}
function turn(threadId, quotaFailed) {
  return { id: "turn-" + threadId, status: quotaFailed ? "failed" : "completed",
    error: quotaFailed ? {
      codexErrorInfo: "usageLimitExceeded", message: "SECRET_BACKEND_ERROR", additionalDetails: "SECRET_DETAILS",
    } : null,
    itemsView: "summary", items: [{ type: "userMessage", text: "SECRET_USER_MESSAGE" }],
  };
}

function createRemoteHarness(t, { sourceFilteredHasTarget = true, visible = true, tabRoute = "remote" } = {}) {
  const previews = [];
  const state = createMemoryMemento();
  const h = createControllerHarness({
    workspaceState: state,
    remoteName: "ssh-remote",
    request(method, params) {
      if (method === "account/rateLimits/read") return quota();
      if (method === "thread/list") return { data: params.sourceKinds
        ? [thread(OUTSIDE, NOW / 1000), ...(sourceFilteredHasTarget
          ? [thread(TARGET, NOW / 1000 - 1)] : [])]
        : [thread(OUTSIDE, NOW / 1000), thread(TARGET, NOW / 1000 - 1)],
        nextCursor: null };
      if (method === "thread/turns/list") return { data: [
        turn(params.threadId, params.threadId === TARGET),
      ], nextCursor: null };
      throw new Error("unexpected " + method);
    },
  });
  h.vscode.extensions = { getExtension: () => undefined };
  h.vscode.window.tabGroups = { all: [{ tabs: visible ? [{
    input: Object.assign(new h.vscode.TabInputCustom(TARGET), {
      uri: { scheme: "openai-codex", authority: "route", path: "/" + tabRoute + "/" + TARGET },
    }),
  }] : [] }] };
  h.vscode.workspace.openTextDocument = async doc => { previews.push(doc); return doc; };
  h.vscode.window.showTextDocument = async () => {};
  t.after(() => h.dispose());
  return { ...h, previews, state };
}

test("Remote SSH current-window thread is not hidden by newer unrelated workspace conversation", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = createRemoteHarness(t, { sourceFilteredHasTarget: true });
  await h.tick();
  assert.equal(readRecoverySlot(h.state, ARMED)?.threadId, TARGET, h.logs.join("\n"));
  assert.equal(h.sends.length, 0);
  assert.equal(readRecoverySlot(h.state, "codexAutoResume.pendingQuotaCandidate"), undefined);
});

test("Remote SSH custom editor can identify a quota-failed thread even when sourceKinds vscode excludes it", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = createRemoteHarness(t, { sourceFilteredHasTarget: false });
  await h.tick();
  assert.equal(readRecoverySlot(h.state, ARMED)?.threadId, TARGET, h.logs.join("\n"));
  assert.ok(h.requests.some(r => r.method === "thread/list" && !r.params.sourceKinds));
  assert.equal(h.sends.length, 0);
});

test("a remote conversation without window ownership evidence is not adopted from an unfiltered source search", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = createRemoteHarness(t, { sourceFilteredHasTarget: false, visible: false });
  await h.tick();
  assert.equal(readRecoverySlot(h.state, ARMED), undefined);
  assert.equal(readRecoverySlot(h.state, "codexAutoResume.recoveryBacklog.v1"), undefined);
  assert.equal(h.sends.length, 0);
  assert.equal(h.requests.filter(r => r.method === "thread/list" && !r.params.sourceKinds).length, 0);
});

test("read-only Remote monitoring diagnostic reveals source/cwd/quota mismatches without user text or state writes", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = createRemoteHarness(t, { sourceFilteredHasTarget: false });
  const beforeState = JSON.stringify(h.state.keys());
  await h.controller.diagnoseMonitoring();
  assert.equal(h.previews.length, 1);
  const content = h.previews[0].content;
  const report = JSON.parse(content);
  assert.equal(report.extension.remoteName, "ssh-remote");
  assert.equal(report.extension.windowCodexEditorTabs, 1);
  assert.equal(report.quota.status, "blocked");
  assert.equal(report.scans.length, 2);
  assert.equal(report.scans[0].visibleTabMatches, 0);
  assert.equal(report.scans[1].visibleTabMatches, 1);
  const matching = report.scans[1].candidates.find(x => x.currentWindowEditorTab);
  assert.equal(matching.latestStatus, "failed");
  assert.equal(matching.structuredQuotaError, "usageLimitExceeded");
  assert.equal(matching.workspaceMatch, true);
  assert.ok(report.interpretation.some(x => x.includes("source filter")));
  for (const sensitive of [TARGET, OUTSIDE, "/workspace", "SECRET_THREAD_PREVIEW",
    "SECRET_BACKEND_ERROR", "SECRET_DETAILS", "SECRET_USER_MESSAGE"]) {
    assert.equal(content.includes(sensitive), false, "diagnostics must not expose " + sensitive);
  }
  assert.equal(JSON.stringify(h.state.keys()), beforeState);
  assert.equal(h.state.updates.length, 0);
  assert.equal(h.sends.length, 0);
});

test("diagnostics flag missing reset timestamp without pretending monitoring has armed a thread", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = createRemoteHarness(t);
  h.setRequestHandler((method, params) => {
    if (method === "account/rateLimits/read") {
      const response = quota();
      response.rateLimits.primary.resetsAt = null;
      return response;
    }
    if (method === "thread/list") return { data: [thread(TARGET, NOW / 1000)], nextCursor: null };
    if (method === "thread/turns/list") return { data: [turn(params.threadId, true)], nextCursor: null };
    throw new Error("unexpected method");
  });
  await h.controller.diagnoseMonitoring();
  const report = JSON.parse(h.previews.at(-1).content);
  assert.equal(report.quota.hasFutureResetTime, false);
  assert.ok(report.interpretation.some(x => x.includes("without a future reset")));
  assert.equal(readRecoverySlot(h.state, ARMED), undefined);
  assert.equal(h.sends.length, 0);
});


test("read-only monitoring explains pre-turn quota rejection without synthesizing a recovery target", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = createRemoteHarness(t);
  h.setRequestHandler((method, params) => {
    if (method === "account/rateLimits/read") return quota();
    if (method === "thread/list") return { data: [thread(TARGET, NOW / 1000)], nextCursor: null };
    if (method === "thread/turns/list") return { data: [turn(params.threadId, false)], nextCursor: null };
    throw new Error("unexpected method");
  });
  await h.controller.diagnoseMonitoring();
  const report = JSON.parse(h.previews.at(-1).content);
  assert.equal(report.quota.status, "blocked");
  assert.ok(report.interpretation.some(x => x.includes("before a Codex turn was persisted")));
  assert.equal(readRecoverySlot(h.state, ARMED), undefined);
  assert.equal(h.sends.length, 0);
});


test("targeted read-only diagnostic uses exact Codex conversation and Turn ID rather than newest completed Turn", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = createRemoteHarness(t);
  const requestedTurn = "00000000-0000-4000-8000-000000000003";
  const newestTurn = "00000000-0000-4000-8000-000000000004";
  const entries = [TARGET, requestedTurn];
  h.vscode.window.showInputBox = async () => entries.shift();
  h.setRequestHandler((method, params) => {
    if (method === "thread/turns/list") {
      assert.equal(params.threadId, TARGET);
      return params.cursor === "older"
        ? { data: [{ id: requestedTurn, status: "failed",
            error: { codexErrorInfo: "usageLimitExceeded", message: "TOP_SECRET_ERROR" } }], nextCursor: null }
        : { data: [{ id: newestTurn, status: "completed", error: null,
            items: [{ type: "userMessage", text: "TOP_SECRET_PROMPT" }] }], nextCursor: "older" };
    }
    if (method === "account/rateLimits/read") return quota();
    throw Error("unexpected diagnostic RPC method " + method);
  });
  const before = h.state.updates.length;
  await h.controller.diagnoseExactThread();
  const report = JSON.parse(h.previews.at(-1).content);
  assert.equal(report.host.remoteName, "ssh-remote");
  assert.equal(report.identity.currentWindowCodexEditorTab, true);
  assert.equal(report.identity.inspectedTurns, 2);
  assert.equal(report.exactTurn.found, true);
  assert.equal(report.exactTurn.status, "failed");
  assert.equal(report.exactTurn.quotaFailureReason, "usageLimitExceeded");
  assert.equal(report.newestTurn.status, "completed");
  assert.equal(report.quota.workspaceCreditsDepleted, true);
  assert.ok(report.interpretation.some(x => x.includes("structured quota failure")));
  for (const secret of [TARGET, requestedTurn, newestTurn, "TOP_SECRET_ERROR", "TOP_SECRET_PROMPT"]) {
    assert.equal(JSON.stringify(report).includes(secret), false);
  }
  assert.equal(h.state.updates.length, before);
  assert.equal(h.sends.length, 0);
});

test("targeted diagnostic never arms a placeholder Turn that the App Server cannot find", async t => {
  t.mock.method(Date, "now", () => NOW);
  const h = createRemoteHarness(t);
  const requestedTurn = "00000000-0000-4000-8000-000000000003";
  const entries = [TARGET, requestedTurn];
  h.vscode.window.showInputBox = async () => entries.shift();
  h.setRequestHandler((method, params) => {
    if (method === "thread/turns/list") return { data: [
      { id: "00000000-0000-4000-8000-000000000004", status: "completed", error: null },
    ], nextCursor: null };
    if (method === "account/rateLimits/read") return quota();
    throw Error("unexpected diagnostic RPC method " + method);
  });
  await h.controller.diagnoseExactThread();
  const report = JSON.parse(h.previews.at(-1).content);
  assert.equal(report.exactTurn.found, false);
  assert.equal(report.newestTurn.status, "completed");
  assert.ok(report.interpretation.some(x => x.includes("not found")));
  assert.equal(readRecoverySlot(h.state, ARMED), undefined);
  assert.equal(h.state.updates.length, 0);
  assert.equal(h.sends.length, 0);
});

test("targeted diagnosis rejects invalid IDs before any App Server request or state change", async t => {
  const h = createRemoteHarness(t);
  h.vscode.window.showInputBox = async () => "../untrusted";
  await h.controller.diagnoseExactThread();
  assert.equal(h.requests.length, 0);
  assert.equal(h.previews.length, 0);
  assert.equal(h.state.updates.length, 0);
  assert.equal(h.sends.length, 0);
});

test("host isolation diagnostic exposes only storage fingerprints and counts without RPC, send or write", async t => {
  const h = createRemoteHarness(t);
  const key = "codexAutoResume.armed";
  await h.state.update(key, {threadId:TARGET,cwd:"/workspace",armedAtMs:NOW,resetAtMs:NOW+1000,
    reason:"usageLimitExceeded",interruptedTurnId:"SECRET_TURN",windowScoped:true});
  const before = h.state.updates.length;
  await h.controller.diagnoseHostIsolation();
  const raw = h.previews.at(-1).content;
  const report = JSON.parse(raw);
  assert.equal(report.host.remoteName,"ssh-remote");
  assert.equal(report.workspace.storageMode,"memento_only");
  assert.equal(report.workspace.kind,"folder");
  assert.equal(report.window.codexEditorCount,1);
  assert.equal(report.window.sidebarOwnership,"not_established");
  assert.equal(report.recoveryState.armed,true);
  assert.equal(report.recoveryState.visibleEditorMatches,1);
  assert.equal(report.recoveryState.scopedCount,1);
  assert.equal(report.recoveryState.status,"readable");
  for (const secret of [TARGET,"/workspace","SECRET_TURN","/unused-test-storage"]) assert.equal(raw.includes(secret),false);
  assert.equal(h.requests.length,0);
  assert.equal(h.clients.length,0);
  assert.equal(h.sends.length,0);
  assert.equal(h.state.updates.length,before);
});

test("host and monitoring diagnostics remain usable on invalid recovery state", async t => {
  const h = createRemoteHarness(t);
  await h.state.update("codexAutoResume.recoveryState.v1",{schemaVersion:999,backlog:[],secret:"SECRET_STATE"});
  const before=h.state.updates.length;
  await h.controller.diagnoseHostIsolation();
  assert.equal(JSON.parse(h.previews.at(-1).content).recoveryState.status,"invalid_or_unavailable");
  assert.equal(h.requests.length,0);
  await h.controller.diagnoseMonitoring();
  const report=JSON.parse(h.previews.at(-1).content);
  assert.equal(report.recoveryState.backlog,"invalid_saved_state");
  assert.equal(report.recoveryState.armed,null);
  assert.equal(h.sends.length,0);
  assert.equal(h.state.updates.length,before);
  assert.ok(h.previews.every(doc=>!doc.content.includes("SECRET_STATE")));
});


function ownerDiagnosticHarness(t, probe, visibleIds=[TARGET]) {
  const h=createControllerHarness({remoteName:"ssh-remote",mocks:{
    "./codexUiIpc":{OWNER_PROBE_MAX_TARGETS:6,probeCodexUiOwners:probe}
  }});
  const previews=[];
  h.vscode.extensions={getExtension:()=>({packageJSON:{version:"fixture"}})};
  h.vscode.window.tabGroups={all:[{tabs:visibleIds.map(id=>({input:new h.vscode.TabInputCustom(id)}))}]};
  h.vscode.workspace.openTextDocument=async doc=>{previews.push(doc);return doc};
  h.vscode.window.showTextDocument=async()=>{};
  t.after(h.dispose);
  return {...h,previews};
}

test("owner diagnostic compares exact editor and explicit IDs without mounting or updating state", async t=>{
  let h;
  const calls=[];
  h=ownerDiagnosticHarness(t,async ids=>{
    calls.push(ids);
    // Simulate the user closing the exact editor during discovery.
    h.vscode.window.tabGroups.all[0].tabs=[];
    return {status:"ready",ownerDiscoveryVersion:1,rows:[
      {status:"owner_found",ownerFingerprint:"a".repeat(24)},{status:"no_owner"}]};
  });
  h.vscode.window.showInputBox=async()=>TARGET+","+OUTSIDE;
  await h.controller.diagnoseIpcOwners();
  const raw=h.previews[0].content,r=JSON.parse(raw);
  assert.deepEqual(calls,[[TARGET,OUTSIDE]]);
  assert.equal(r.selection,"explicit_ids");
  assert.equal(r.window.editorSetChanged,true);
  assert.deepEqual(r.targets.map(x=>[x.exactEditorBefore,x.exactEditorAfter,x.ownerStatus,x.ownerWindowAttribution]),[
    [true,false,"owner_found","not_established"],[false,false,"no_owner","not_established"]]);
  for(const secret of [TARGET,OUTSIDE,"/workspace"])assert.ok(!raw.includes(secret));
  assert.equal(h.context.workspaceState.updates.length,0);
  assert.equal(h.requests.length,0);
  assert.equal(h.sends.length,0);
  assert.equal(h.clients.length,0);
  assert.equal(h.vscode.executedCommands.length,0);
});

test("blank input probes only bounded exact editor IDs; invalid and cancelled input never reaches IPC",async t=>{
  const calls=[];
  const ids=Array.from({length:8},(_,i)=>"00000000-0000-4000-8000-"+String(i).padStart(12,"0"));
  const h=ownerDiagnosticHarness(t,async targets=>{
    calls.push(targets);
    return {status:"ready",rows:targets.map(()=>({status:"no_owner"}))};
  },ids);
  h.vscode.window.showInputBox=async()=>undefined;
  await h.controller.diagnoseIpcOwners();
  h.vscode.window.showInputBox=async()=>TARGET+","+TARGET;
  await h.controller.diagnoseIpcOwners();
  h.vscode.window.showInputBox=async()=>"";
  await h.controller.diagnoseIpcOwners();
  assert.deepEqual(calls,[ids.slice(0,6)]);
  const r=JSON.parse(h.previews[0].content);
  assert.equal(r.omittedVisibleTargets,2);
  assert.equal(r.targets.length,6);
  assert.ok(r.targets.every(x=>x.exactEditorBefore&&x.exactEditorAfter&&x.ownerWindowAttribution==="not_established"));
});
