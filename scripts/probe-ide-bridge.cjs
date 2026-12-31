"use strict";
// Developer-only JSONL <-> WebSocket adapter. Never a production CLI.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const readline = require("node:readline");
const crypto = require("node:crypto");
const { createProbeWebSocket } = require("./probe-websocket.cjs");
const { childProcess, stop, proxy, FIXTURE_INPUT } = require("./probe-shared-app-server.cjs");

const GENERAL = new Set(["initialize", "thread/list", "thread/loaded/list", "model/list",
  "config/read", "configRequirements/read", "account/read", "experimentalFeature/list", "permissionProfile/list", "collaborationMode/list"]);
const EXACT = new Set(["thread/read", "thread/resume", "thread/turns/list", "thread/items/list",
  "thread/attachment/list", "thread/subscribe", "thread/unsubscribe"]);
const IDE_ARGS = ["-c", "features.code_mode_host=true", "-c", "features.windows_sandbox_service=true", "app-server", "--analytics-default-enabled"];

function samePath(value, expected) {
  if(typeof value !== "string" || typeof expected !== "string" || !path.isAbsolute(value) || !path.isAbsolute(expected)) return false;
  const normalize = p => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
  return normalize(value) === normalize(expected);
}

const fixtureFeatures = new Set(["plugins","apps","remote_plugin","plugin_sharing","recommended_plugins","code_mode_host","code_mode_host_grpc"]);
function rejectedConfigFields(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return ["invalid_config_shape"];
  const rejected = [];
  for (const [key,value] of Object.entries(config)) {
    let valid = false;
    switch(key) {
      case "model": valid = value === "fixture-model" || value === null; break;
      case "model_provider": valid = value === "fixture" || value === null; break;
      case "model_reasoning_effort": valid = [null,"none","minimal","low","medium","high","xhigh","max"].includes(value); break;
      case "model_reasoning_summary": valid = [null,"none","auto","concise","detailed"].includes(value); break;
      case "model_verbosity": valid = [null,"low","medium","high"].includes(value); break;
      case "personality": valid = [null,"none","friendly","pragmatic"].includes(value); break;
      case "approval_policy": valid = value === "never"; break;
      case "sandbox_mode": valid = value === "read-only"; break;
      case "cli_auth_credentials_store": valid = value === "file"; break;
      case "check_for_update_on_startup": valid = value === false; break;
      case "mcp_servers": valid = value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0; break;
      // Official IDE explicitly disables its Pages artifact tools in
      // resume metadata. Accept denial-only records, never enablement
      // or an approval policy. The fixture still has apps=false.
      case "apps.connector_openai_pages.tools":
        valid = value && typeof value === "object" && !Array.isArray(value) &&
          Object.entries(value).every(([name,rule])=>/^chatgpt_space\.[a-z_]{1,80}$/.test(name) &&
            rule && typeof rule === "object" && !Array.isArray(rule) &&
            Object.keys(rule).length === 1 && rule.enabled === false);
        break;
      case "features": valid = value && typeof value === "object" && !Array.isArray(value) &&
        Object.entries(value).every(([name,enabled])=>fixtureFeatures.has(name)&&enabled===false); break;
      default:
        if (key.startsWith("features.")) valid = fixtureFeatures.has(key.slice(9)) && value === false;
    }
    if(!valid) rejected.push(/^[a-zA-Z0-9_.-]{1,80}$/.test(key)?key:"unknown");
  }
  return rejected;
}

/** Allow only explicit metadata equal to the synthetic fixture. Never
 * silently strip or rewrite actual IDE settings to get a passing test. */
function rejectedResumeFields(params, fixtureId, fixture = {}) {
  const errors = [];
  for(const [key,value] of Object.entries(params)) {
    let valid = value === null || value === undefined;
    if(key === "threadId") valid = value === fixtureId;
    else if(!valid) {
      switch(key) {
        case "excludeTurns": valid = typeof value === "boolean"; break;
        case "cwd": valid = samePath(value,fixture.workspace); break;
        case "path": valid = samePath(value,fixture.rolloutPath); break;
        case "model": valid = value === "fixture-model"; break;
        case "modelProvider": valid = value === "fixture"; break;
        case "approvalPolicy": valid = value === "never"; break;
        case "sandbox": valid = value === "read-only"; break;
        case "approvalsReviewer": valid = value === "user"; break;
        case "initialTurnsPage": valid = value && Object.keys(value).length === 3 &&
          value.limit === 5 && value.itemsView === "full" && value.sortDirection === "desc"; break;
        case "personality": valid = ["none","friendly","pragmatic"].includes(value); break;
        case "config": valid = rejectedConfigFields(value).length === 0; break;
      }
    }
    if(!valid) errors.push(/^[a-zA-Z0-9_/-]{1,80}$/.test(key) ? key : "unknown");
  }
  if(params.threadId !== fixtureId && !errors.includes("threadId")) errors.push("threadId");
  return errors;
}

function decide(message, fixtureId, fixture = {}) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const { method, id } = message;
  const p = message.params ?? {};
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  if (method === "initialized" && id === undefined) return true;
  if (typeof id !== "string" && !Number.isSafeInteger(id)) return false;
  if (EXACT.has(method)) {
    if (p.threadId !== fixtureId) return false;
    // Resume cannot redirect provider, config, cwd, or permission policy.
    if (method === "thread/resume") return rejectedResumeFields(p, fixtureId, fixture).length === 0;
    return true;
  }
  if (!GENERAL.has(method)) return false;
  if (method === "account/read") return p.refreshToken !== true;
  // Read-only access to the private synthetic server. No global account
  // quota/login/token refresh, no config writes, no server-side tool calls.
  return true;
}

function validInvocation(args) {
  return args.length === IDE_ARGS.length && args.every((arg, index) => arg === IDE_ARGS[index]);
}

async function main() {
  const root = path.dirname(__dirname);
  assert.equal(path.basename(__dirname), "bridge");
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json"), "utf8"));
  assert.equal(cfg.token, process.env.CAR_IDE_PROBE_TOKEN);
  assert(cfg.token.length >= 32 && path.isAbsolute(cfg.binary));
  assert.equal(cfg.socket, path.join(root, "probe.sock"));
  assert.equal(cfg.env.CODEX_HOME, path.join(root, "codex"));
  assert.equal(cfg.env.HOME, path.join(root, "home"));
  assert(/^[0-9a-f-]{36}$/i.test(cfg.fixtureId));
  // Load the compiled production-side primitive only inside this fixture.
  // These generation IDs are allocated by the same test runner that
  // created the private socket and disposable VS Code process.
  const { SharedAppServerBinding } = require("./sharedAppServerBinding.js");
  const { SharedTurnAttempt } = require("./sharedTurnAttempt.js");
  assert(/^[0-9a-f-]{36}$/i.test(cfg.beforeTurnId));
  const binding = new SharedAppServerBinding(cfg.serverInstance,cfg.windowInstance);
  let checkedLease, challengeTimer, checkedChallenge, challengeTask, external;
  const journal = path.join(root, "ide-wire.jsonl");
  let count = 0;
  function record(row) {
    if (++count > 1000) throw Error("Fixture event limit");
    fs.appendFileSync(journal, JSON.stringify(row) + "\n");
  }
  const proc = childProcess(cfg.binary, ["app-server", "proxy", "--sock", cfg.socket], cfg.env, root);
  let resolveDone, failed = false;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const pending = new Map();
  let socket;
  const write = message => process.stdout.write(JSON.stringify(message) + "\n");
  const safeMethod=value=>typeof value==="string"&&/^[a-zA-Z0-9_/-]{1,100}$/.test(value)?value:"response_or_unknown";
  function observe(direction,msg) {
    const before=checkedLease&&binding.isCurrent(checkedLease);
    if(direction==="server")binding.observeServer(msg);else binding.observeClient(msg);
    if(before&&!binding.isCurrent(checkedLease)){
      record({kind:"binding_invalidated",direction,method:safeMethod(msg.method??pending.get(msg.id)?.method)});
    }
  }
  function finish(error) {
    if (error) failed = true;
    binding.close();
    resolveDone();
  }
  async function runGuardedFixture(challenge) {
    const requests=[];
    let outcome={status:"not_sent",reason:"preflight_failed"};
    try {
      assert(binding.capture(cfg.fixtureId),"IDE binding absent before external connect");
      // The external writer is created only for this synthetic server,
      // with the same explicit private socket and no real account.
      external=proxy(cfg.binary,cfg.env,root,cfg.socket,"guarded",requests,true);
      await external.initialize();
      external.setFixtureId(cfg.fixtureId);
      const resumed=await external.request("thread/resume",{threadId:cfg.fixtureId,excludeTurns:true});
      assert.equal(resumed.thread?.id,cfg.fixtureId);
      // A second client's resume may emit asynchronous lifecycle
      // notifications on the IDE stream. Finish fixture preparation
      // before capturing the one-use attempt. Never retry a submitted
      // or cancelled attempt, and keep every final fence unchanged.
      const deadline=Date.now()+3000;
      while(Date.now()<deadline){
        const candidate=binding.capture(cfg.fixtureId);
        if(!candidate)break;
        await new Promise(resolve=>setTimeout(resolve,300));
        if(binding.isCurrent(candidate)){checkedLease=candidate;break;}
      }
      const current=Boolean(checkedLease&&binding.isCurrent(checkedLease));
      record({kind:"binding_check",nonce:challenge.nonce,current});
      if(current){
        const identity=Object.freeze({serverInstance:cfg.serverInstance,windowInstance:cfg.windowInstance,writerInstance:crypto.randomUUID()});
        const port={
          identity:()=>external.proc.exited?undefined:identity,
          async readLatest(threadId){
            const history=await external.request("thread/read",{threadId,includeTurns:true});
            const latest=history.thread?.turns?.at(-1);
            return latest?{threadId:history.thread.id,turnId:latest.id,status:latest.status}:undefined;
          },
          async startTurn(threadId){
            const result=await external.request("turn/start",{threadId,input:FIXTURE_INPUT});
            return {turnId:result.turn?.id};
          },
        };
        const attempt=new SharedTurnAttempt(binding,checkedLease,port,
          {threadId:cfg.fixtureId,turnId:cfg.beforeTurnId,status:"completed"},async()=>{
            // The fixture has no pending user input or real work target.
            // Only the fixed one-use challenge is authorized here.
            const latest=JSON.parse(fs.readFileSync(path.join(root,"binding-challenge.json"),"utf8"));
            assert.equal(latest.nonce,challenge.nonce);
            assert.equal(latest.mode,"guarded_fixture");
            assert.equal(cfg.token,process.env.CAR_IDE_PROBE_TOKEN);
          });
        outcome=await attempt.execute();
      }else outcome={status:"not_sent",reason:"binding_changed"};
    }catch{
      // Any unexpected failure outside the guarded attempt cannot
      // establish a successful submission. The fixture never retries.
      // Preserve unknown once the request crossed the actual send boundary.
      if(requests.some(([,method])=>method==="turn/start"))outcome={status:"delivery_unknown"};
    }
    record({kind:"guarded_submit",status:outcome.status});
    fs.writeFileSync(path.join(root,"guarded-submit-result.json"),JSON.stringify({nonce:challenge.nonce,outcome,requests}),{flag:"wx"});
  }
  function checkBindingChallenge() {
    if(checkedChallenge)return;
    try {
      const challenge=JSON.parse(fs.readFileSync(path.join(root,"binding-challenge.json"),"utf8"));
      if(typeof challenge.nonce!=="string" || !/^[0-9a-f-]{36}$/i.test(challenge.nonce) ||
        challenge.mode!=="guarded_fixture")return;
      checkedChallenge=challenge.nonce;
      challengeTask=runGuardedFixture(challenge).catch(()=>finish(true));
    }catch(error) {
      if(error.code==="ENOENT" || error instanceof SyntaxError) return;
      finish(true);
    }
  }
  socket = createProbeWebSocket(proc.child.stdout, proc.child.stdin, {
    timeoutMs: 12000,
    onError: () => finish(true),
    onMessage(line) {
      const msg = JSON.parse(line);
      observe("server",msg);
      if (msg.method && msg.id !== undefined) {
        record({ kind: "unexpected_server_request" }); finish(true); return;
      }
      if (msg.id !== undefined) {
        const meta = pending.get(msg.id);
        if (!meta) { finish(true); return; }
        pending.delete(msg.id);
        // No raw IDs, payloads, prompts, paths or errors in the journal.
        const exactResult = msg.result?.thread?.id === cfg.fixtureId ||
          (meta.method === "thread/list" && Array.isArray(msg.result?.data) &&
            msg.result.data.some(thread => thread.id === cfg.fixtureId)) ||
          (meta.method === "thread/loaded/list" && msg.result?.data?.includes(cfg.fixtureId));
        record({ kind: "response", method: meta.method, exact: meta.exact,
          exactResult: Boolean(exactResult), ok: !msg.error && Object.hasOwn(msg, "result") });
        write(msg);
        if(meta.method==="thread/resume"&&meta.exact&&exactResult&&binding.capture(cfg.fixtureId)) {
          record({kind:"binding_observed",exact:true});
        }
        return;
      }
      if (typeof msg.method !== "string") { finish(true); return; }
      if (msg.params?.threadId && msg.params.threadId !== cfg.fixtureId) { finish(true); return; }
      if (msg.method === "turn/completed") record({ kind: "completion", exact: msg.params?.threadId === cfg.fixtureId,
        status: msg.params?.turn?.status === "completed" ? "completed" : "other",
        priorBindingFenced: Boolean(checkedLease&&!binding.isCurrent(checkedLease)),
        turnFingerprint: typeof msg.params?.turn?.id === "string" ?
          crypto.createHash("sha256").update(msg.params.turn.id).digest("hex").slice(0,24) : null });
      write(msg);
    },
  });
  socket.ready.catch(() => {});
  proc.done.then(() => finish(true));
  // Leave stdin untouched until upgrade; constructing readline earlier
  // and pausing it could consume a line before our handler is registered.
  let rl;
  try {
    await socket.ready;
    record({ kind: "connected" });
    challengeTimer=setInterval(checkBindingChallenge,100);
    rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", line => {
      try {
        if (line.length > 4 * 1024 * 1024) throw Error("Oversized IDE request");
        const msg = JSON.parse(line);
        if (!decide(msg, cfg.fixtureId, cfg)) {
          const method = typeof msg.method === "string" && /^[a-zA-Z0-9_/-]{1,100}$/.test(msg.method) ? msg.method : "unknown";
          record({ kind: "blocked", method, ...(method === "thread/resume" && msg.params && typeof msg.params === "object" ?
            { rejectedFields: rejectedResumeFields(msg.params,cfg.fixtureId,cfg),
              rejectedConfigFields: msg.params.config == null ? [] : rejectedConfigFields(msg.params.config) } : {}) });
          if (typeof msg.id === "string" || Number.isSafeInteger(msg.id)) write({ id: msg.id, error: { code: -32601, message: "Method not allowed in isolated IDE fixture" } });
          return;
        }
        if (msg.id !== undefined) {
          if (pending.has(msg.id) || pending.size >= 100) throw Error("Invalid request identity");
          pending.set(msg.id, { method: msg.method, exact: msg.params?.threadId === cfg.fixtureId });
        }
        record({ kind: "request", method: msg.method, exact: msg.params?.threadId === cfg.fixtureId });
        observe("client",msg);
        socket.send(JSON.stringify(msg));
      } catch { finish(true); }
    });
    rl.once("close", () => finish(false));
    process.stdout.on("error", () => finish(true));
    rl.resume();
    await done;
  } finally {
    if(challengeTimer)clearInterval(challengeTimer);
    binding.close();
    rl?.close();
    process.stdin.pause();
    socket.dispose();
    if(external)await stop(external.proc);
    if(challengeTask)await challengeTask;
    await stop(proc);
    record({ kind: "closed", failed });
  }
  return failed ? 1 : 0;
}
module.exports = { decide, validInvocation, rejectedResumeFields, rejectedConfigFields };
if (require.main === module) main().then(code => { process.exitCode = code; }).catch(() => {
  process.stderr.write("Isolated IDE adapter failed\n"); process.exitCode = 1;
});
