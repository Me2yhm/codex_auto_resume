#!/usr/bin/env node
"use strict";
// Developer-only compatibility experiment. Never attach to a real daemon,
// real conversation, user configuration or account. Optional synthetic
// turns talk only to a purpose-built loopback model fixture.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { createProbeWebSocket } = require("./probe-websocket.cjs");
const assert = require("node:assert/strict");
const { createFixtureModel } = require("./probe-fixture-model.cjs");
const FIXTURE_INPUT = [{ type: "text", text: "Synthetic transport fixture.", text_elements: [] }];

const TIMEOUT_MS = 12_000;
const ALLOWED = new Set(["initialize", "thread/loaded/list", "thread/start", "thread/read", "thread/resume"]);
const CONFIG = [
  'model = "fixture-model"',
  'model_provider = "fixture"',
  'cli_auth_credentials_store = "file"',
  'check_for_update_on_startup = false',
  'sandbox_mode = "read-only"',
  'approval_policy = "never"',
  '[analytics]',
  'enabled = false',
  '[features]',
  'plugins = false',
  'apps = false',
  'remote_plugin = false',
  'plugin_sharing = false',
  'recommended_plugins = false',
  'code_mode_host = false',
  'code_mode_host_grpc = false',
  '[model_providers.fixture]',
  'name = "Isolated fixture"',
  'base_url = "http://127.0.0.1:1/v1"',
  'wire_api = "responses"',
  'requires_openai_auth = false',
  '',
].join("\n");

function isolatedEnvironment(root, source = process.env) {
  // No inherited account tokens, proxy, CODEX_ overrides, SSH credentials
  // or real user home. Retain only OS runtime variables. The executable
  // path is supplied explicitly; no PATH-based Codex discovery is needed.
  const env = {};
  const keys = /^(SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PATHEXT|PATH|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|LANG|LC_ALL)$/i;
  for (const [key, value] of Object.entries(source)) {
    if (keys.test(key) && typeof value === "string") env[key] = value;
  }
  const dirs = {
    CODEX_HOME: "codex", HOME: "home", USERPROFILE: "home",
    APPDATA: "appdata", LOCALAPPDATA: "localappdata",
    XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data",
    XDG_CACHE_HOME: "cache", XDG_STATE_HOME: "state",
    TMP: "tmp", TEMP: "tmp", TMPDIR: "tmp",
  };
  for (const [key, name] of Object.entries(dirs)) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    env[key] = dir;
  }
  // A real app-server can bootstrap a plugin catalog at startup, before
  // any RPC. Disable that in CONFIG and independently deny Git transports
  // in the isolated environment, including HTTPS and local file clones.
  const gitConfig = path.join(root, "empty.gitconfig");
  fs.writeFileSync(gitConfig, "", { flag: "wx", mode: 0o600 });
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.allow",
    GIT_CONFIG_VALUE_0: "never", GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never",
  });
  return env;
}

/** Protect ONLY a directory freshly created by this process. Windows
 * mkdtemp inherits ACLs; the app-server refuses a non-private socket dir.
 * Install an explicit user-only ACL rather than relaxing that check.
 * No existing home, service directory or production ACL is modified. */
function protectFixtureRoot(root) {
  const stat = fs.lstatSync(root);
  assert(stat.isDirectory() && !stat.isSymbolicLink(), "Fixture root is not a directory");
  assert.equal(fs.readdirSync(root).length, 0, "Fixture root must be empty");
  if (process.platform !== "win32") {
    fs.chmodSync(root, 0o700);
    return;
  }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  assert(systemRoot && path.isAbsolute(systemRoot), "Missing Windows system directory");
  const shell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = [
    "$ErrorActionPreference='Stop'",
    "$root=$env:CAR_PRIVATE_FIXTURE_ROOT",
    "$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$acl=New-Object System.Security.AccessControl.DirectorySecurity",
    "$acl.SetOwner($sid)",
    "$acl.SetAccessRuleProtection($true,$false)",
    "$rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')",
    "$acl.SetAccessRule($rule)",
    "Set-Acl -LiteralPath $root -AclObject $acl",
    "$actual=Get-Acl -LiteralPath $root",
    "if(!$actual.AreAccessRulesProtected){throw 'Fixture ACL inheritance not disabled'}",
    "$rules=@($actual.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))",
    "if($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].AccessControlType -ne 'Allow'){throw 'Fixture ACL not private'}",
  ].join("; ");
  const child = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", command], {
    env: { ...process.env, CAR_PRIVATE_FIXTURE_ROOT: root },
    windowsHide: true, shell: false, encoding: "utf8", timeout: TIMEOUT_MS,
  });
  if (child.error || child.status !== 0) throw new Error("Fixture ACL setup failed");
}

function classify(message) {
  const text = String(message);
  if (/socket directory is not private|fixture acl/i.test(text)) return "socket_directory_not_private";
  if (/no rollout found/i.test(text)) return "no_rollout";
  if (/active writer|another writer/i.test(text)) return "writer_conflict";
  if (/10050|dead network|network.*down/i.test(text)) return "socket_network_unavailable";
  if (/not supported|unsupported|not implemented/i.test(text)) return "unsupported";
  if (/permission denied|access is denied|EPERM|EACCES/i.test(text)) return "permission_denied";
  if (/not found|does not exist|ENOENT|no such file/i.test(text)) return "not_found";
  if (/timeout|timed out/i.test(text)) return "timeout";
  if (/auth|sign.in|login|credentials/i.test(text)) return "authentication_required";
  if (/config|unknown field/i.test(text)) return "configuration_error";
  return "other";
}

function childProcess(binary, args, env, cwd) {
  const child = spawn(binary, args, { env, cwd, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  // Keep only a bounded private diagnostic tail. Never print arbitrary
  // stderr, response payloads, full IDs, or home paths to the report.
  const row = { child, stdout: "", stderr: "", exited: false, exitCode: null };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => { row.stdout = (row.stdout + chunk).slice(-8192); });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { row.stderr = (row.stderr + chunk).slice(-8192); });
  row.done = new Promise(resolve => {
    child.once("error", error => { row.stderr = String(error); row.exited = true; resolve(); });
    // "close" waits for every inherited pipe handle; a grandchild can
    // keep it open after the actual child exited, especially on Windows.
    child.once("exit", code => { row.exitCode = code; row.exited = true; resolve(); });
  });
  child.stdin.on("error", () => {});
  return row;
}

function proxy(binary, env, root, socketPath, label, requests, allowFixtureTurns) {
  const proc = childProcess(binary, ["app-server", "proxy", "--sock", socketPath], env, root);
  let nextId = 0;
  const pending = new Map();
  let socket, fixtureId;
  const completed = new Map();
  const rejectAll = error => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear();
  };
  proc.done.then(() => rejectAll(new Error("Proxy closed: " + proc.stderr)));
  const receive = line => {
    let message;
    try { message = JSON.parse(line); } catch { rejectAll(new Error("Invalid response JSON")); return; }
    if (message.method && message.id !== undefined) {
      // No tool approval, attestation, authentication or interactive
      // server request is ever handled by this experiment.
      rejectAll(new Error("Unexpected server request"));
      proc.child.kill();
      return;
    }
    if (message.method === "turn/completed" && message.id === undefined && fixtureId && message.params?.threadId === fixtureId) {
      const turn = message.params.turn;
      if (typeof turn?.id === "string" && completed.size < 8) completed.set(turn.id, turn.status);
    }
    const item = pending.get(message.id);
    if (!item) return; // Ignore other notification payloads.
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.error) {
      const e = new Error(message.error.message || "RPC error");
      e.rpcCode = message.error.code;
      item.reject(e);
    } else if (Object.hasOwn(message, "result")) item.resolve(message.result);
    else item.reject(new Error("Missing RPC result"));
  };
  socket = createProbeWebSocket(proc.child.stdout, proc.child.stdin, {
    timeoutMs: TIMEOUT_MS,
    onMessage: receive,
    onError: error => { rejectAll(error); if (!proc.exited) proc.child.kill(); },
  });
  // Observe the rejection immediately; initialize also awaits the same
  // promise. This prevents a failed early handshake from going unhandled.
  socket.ready.catch(() => {});
  proc.done.then(() => socket.dispose());
  function request(method, params = {}) {
    assert(ALLOWED.has(method) || (method === "turn/start" && allowFixtureTurns &&
      fixtureId && params.threadId === fixtureId && JSON.stringify(params.input) === JSON.stringify(FIXTURE_INPUT)),
      "Method not permitted by isolated probe");
    if (["thread/read", "thread/resume"].includes(method)) assert(fixtureId && params.threadId === fixtureId, "Not the synthetic thread");
    assert(!proc.exited, "Proxy exited");
    const id = ++nextId;
    requests.push([label, method]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + " timed out")); }, TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try { socket.send(JSON.stringify({ id, method, params })); }
      catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
    });
  }
  async function initialize() {
    await socket.ready;
    await request("initialize", { clientInfo: { name: "codex-auto-resume-probe", title: "Isolated shared App Server probe", version: "0.0.1" } });
    socket.send(JSON.stringify({ method: "initialized", params: {} }));
  }
  return {
    proc, request, initialize,
    setFixtureId(id) { assert(!fixtureId || fixtureId === id); fixtureId = id; },
    async waitCompleted(id) {
      const deadline = Date.now() + TIMEOUT_MS;
      while (!completed.has(id) && !proc.exited && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      if (!completed.has(id)) throw new Error("Synthetic turn completion timed out");
      if (completed.get(id) !== "completed") throw new Error("Synthetic turn did not complete");
    },
  };
}

async function stop(row) {
  if (!row) return;
  try {
    if (!row.exited) {
      // Only stop children created by this invocation, never look up or
      // terminate an installed service, daemon, or real VS Code process.
      row.child.stdin.end();
      row.child.kill();
      let timer;
      await Promise.race([row.done, new Promise(resolve => { timer = setTimeout(resolve, 3000); })]);
      clearTimeout(timer);
    }
    if (!row.exited) throw new Error("Isolated child did not exit");
  } finally {
    row.child.stdin.destroy();
    row.child.stdout.destroy();
    row.child.stderr.destroy();
    row.child.unref();
  }
}

/** Windows AF_UNIX paths can be listed but return EACCES to Node stat.
 * A new directory entry is only a readiness hint, not a working connection;
 * the explicit proxy's initialize handshake is the actual readiness proof. */
function socketEntryPresent(root) {
  return fs.readdirSync(root).includes("probe.sock");
}

function removeFixture(root) {
  if (process.platform === "win32" && socketEntryPresent(root)) {
    // Node cannot stat Windows AF_UNIX reparse points. Remove only this
    // exact known fixture socket leaf, never follow it or search other homes.
    const systemRoot = process.env.SystemRoot || process.env.WINDIR;
    const shell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const cleanup = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; Remove-Item -LiteralPath $env:CAR_FIXTURE_SOCKET -Force"], {
      env: { ...process.env, CAR_FIXTURE_SOCKET: path.join(root, "probe.sock") },
      windowsHide: true, shell: false, timeout: TIMEOUT_MS,
    });
    if (cleanup.error || cleanup.status !== 0) throw new Error("Fixture socket cleanup failed");
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

async function run(binary, withFixtureTurns = false) {
  assert(typeof binary === "string" && path.isAbsolute(binary), "Pass the exact absolute path to the installed Codex executable");
  assert(fs.statSync(binary).isFile(), "Expected a regular executable file");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "car-"));
  const report = { result: "FAIL", transport: "private_unix_socket_websocket", stage: "fixture_setup",
    mode: withFixtureTurns ? "synthetic_turns" : "no_turns", requests: [], checks: {},
    realConversationTargets: 0, turnRequests: 0, fixtureModelRequests: 0 };
  let server, a, b, model;
  try {
    protectFixtureRoot(root);
    const env = isolatedEnvironment(root);
    const socket = path.join(root, "probe.sock");
    if (withFixtureTurns) model = await createFixtureModel();
    const config = model ? CONFIG.replace("http://127.0.0.1:1/v1", model.baseUrl) : CONFIG;
    fs.writeFileSync(path.join(env.CODEX_HOME, "config.toml"), config, { mode: 0o600, flag: "wx" });
    report.stage = "startup";
    server = childProcess(binary, ["app-server", "--listen", "unix://" + socket], env, root);
    server.child.stdout.resume();
    // Never connect to the default control socket. Wait only for the
    // new endpoint in our fresh directory.
    const deadline = Date.now() + TIMEOUT_MS;
    while (!socketEntryPresent(root) && !server.exited && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!socketEntryPresent(root) || server.exited) throw new Error(server.stderr || "Private socket startup timed out");
    report.stage = "client_a_initialize";
    a = proxy(binary, env, root, socket, "A", report.requests, withFixtureTurns);
    await a.initialize();
    report.stage = "client_b_initialize";
    b = proxy(binary, env, root, socket, "B", report.requests, withFixtureTurns);
    await b.initialize();
    report.checks.twoClientsInitialized = true;
    report.stage = "empty_shared_server";
    const [beforeA, beforeB] = await Promise.all([a.request("thread/loaded/list"), b.request("thread/loaded/list")]);
    assert.deepEqual(beforeA.data, []);
    assert.deepEqual(beforeB.data, []);
    report.stage = "create_synthetic_thread";
    const started = await a.request("thread/start", { cwd: root, model: "fixture-model", modelProvider: "fixture", ephemeral: false });
    const id = started.thread?.id;
    assert(typeof id === "string" && id.length > 0, "Missing synthetic thread identity");
    a.setFixtureId(id); b.setFixtureId(id);
    report.stage = "observe_same_loaded_thread";
    const list = await b.request("thread/loaded/list");
    assert(list.data.includes(id), "Second client does not see the same loaded thread");
    report.checks.sharedLoadedIdentity = true;
    if (!withFixtureTurns) {
      report.stage = "resume_empty_fixture";
      try {
        const resumed = await b.request("thread/resume", { threadId: id, excludeTurns: true });
        assert.equal(resumed.thread?.id, id);
        report.checks.emptyResume = "accepted";
      } catch (error) {
        if (error.rpcCode !== -32600 || classify(error.message) !== "no_rollout") throw error;
        report.checks.emptyResume = "no_rollout";
      }
    } else {
      async function start(client) {
        const result = await client.request("turn/start", { threadId: id, input: FIXTURE_INPUT });
        assert(typeof result.turn?.id === "string");
        return result.turn.id;
      }
      report.stage = "first_fixture_turn";
      const first = await start(a);
      await a.waitCompleted(first);
      report.checks.firstFixtureTurn = true;
      report.stage = "resume_persisted_fixture";
      const resumed = await b.request("thread/resume", { threadId: id, excludeTurns: true });
      assert.equal(resumed.thread?.id, id);
      report.checks.sameThreadResumed = true;
      report.stage = "second_fixture_turn";
      const second = await start(b);
      assert.notEqual(second, first);
      await b.waitCompleted(second);
      report.checks.secondFixtureTurn = true;
      report.stage = "observe_other_client_completion";
      await a.waitCompleted(second);
      report.checks.crossClientCompletion = true;
      report.stage = "verify_history";
      const history = await a.request("thread/read", { threadId: id, includeTurns: true });
      assert.equal(history.thread?.id, id);
      assert.deepEqual(history.thread.turns.map(turn => turn.id), [first, second]);
      assert(history.thread.turns.every(turn => turn.status === "completed"));
      assert.equal(model.state.accepted, 2);
      assert.equal(model.state.rejected, 0);
      report.checks.sameTwoTurnHistory = true;
    }
    const after = await a.request("thread/loaded/list");
    assert(after.data.includes(id), "First client lost the shared loaded identity");
    report.stage = "complete";
    report.result = "PASS";
  } catch (error) {
    report.category = classify(error.message);
    if (Number.isInteger(error.rpcCode)) report.rpcCode = error.rpcCode;
  } finally {
    for (const child of [b?.proc, a?.proc, server]) {
      try { await stop(child); } catch { report.result = "FAIL"; report.cleanup = "child_exit_unconfirmed"; }
    }
    report.serverExitCode = server?.exitCode ?? null;
    report.turnRequests = report.requests.filter(([, method]) => method === "turn/start").length;
    report.fixtureModelRequests = model?.state.accepted ?? 0;
    if (model) {
      report.fixtureRejectedRequests = model.state.rejected;
      try { await model.close(); } catch { report.result = "FAIL"; report.cleanup = "fixture_model_exit_unconfirmed"; }
    }
    if (!report.cleanup) {
      try { removeFixture(root); report.cleanup = "complete"; }
      catch { report.cleanup = "temporary_files_retained"; }
    }
  }
  return report;
}

module.exports = { isolatedEnvironment, classify, socketEntryPresent,
  protectFixtureRoot, childProcess, proxy, stop, removeFixture, CONFIG, FIXTURE_INPUT };
if (require.main === module) {
  if (process.argv.length !== 3 && !(process.argv.length === 4 && process.argv[3] === "--fixture-turns")) {
    console.error("Usage: node scripts/probe-shared-app-server.cjs ABSOLUTE_CODEX_EXECUTABLE [--fixture-turns]");
    process.exitCode = 2;
  } else run(process.argv[2], process.argv[3] === "--fixture-turns").then(report => {
    console.log(JSON.stringify(report));
    process.exitCode = report.result === "PASS" && report.cleanup === "complete" ? 0 : 1;
  }).catch(error => {
    console.error(JSON.stringify({ result: "FAIL", stage: "fixture_setup", category: classify(error.message) }));
    process.exitCode = 1;
  });
}
