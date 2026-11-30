"use strict";
// Developer-only JSONL <-> WebSocket adapter. Never a production CLI.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const readline = require("node:readline");
const crypto = require("node:crypto");
const { createProbeWebSocket } = require("./probe-websocket.cjs");
const { childProcess, stop } = require("./probe-shared-app-server.cjs");

const GENERAL = new Set(["initialize", "thread/list", "thread/loaded/list", "model/list",
  "config/read", "configRequirements/read", "account/read"]);
const EXACT = new Set(["thread/read", "thread/resume", "thread/turns/list", "thread/subscribe", "thread/unsubscribe"]);
const IDE_ARGS = ["-c", "features.code_mode_host=true", "-c", "features.windows_sandbox_service=true", "app-server", "--analytics-default-enabled"];

function decide(message, fixtureId) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const { method, id } = message;
  const p = message.params ?? {};
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  if (method === "initialized" && id === undefined) return true;
  if (typeof id !== "string" && !Number.isSafeInteger(id)) return false;
  if (EXACT.has(method)) {
    if (p.threadId !== fixtureId) return false;
    // Resume cannot redirect provider, config, cwd, or permission policy.
    if (method === "thread/resume") return Object.entries(p).every(([key, value]) =>
      ["threadId", "excludeTurns"].includes(key) || value === null || value === undefined);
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
  function finish(error) {
    if (error) failed = true;
    resolveDone();
  }
  socket = createProbeWebSocket(proc.child.stdout, proc.child.stdin, {
    timeoutMs: 12000,
    onError: () => finish(true),
    onMessage(line) {
      const msg = JSON.parse(line);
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
        return;
      }
      if (typeof msg.method !== "string") { finish(true); return; }
      if (msg.params?.threadId && msg.params.threadId !== cfg.fixtureId) { finish(true); return; }
      if (msg.method === "turn/completed") record({ kind: "completion", exact: msg.params?.threadId === cfg.fixtureId,
        status: msg.params?.turn?.status === "completed" ? "completed" : "other",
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
    rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", line => {
      try {
        if (line.length > 4 * 1024 * 1024) throw Error("Oversized IDE request");
        const msg = JSON.parse(line);
        if (!decide(msg, cfg.fixtureId)) {
          const method = typeof msg.method === "string" && /^[a-zA-Z0-9_/-]{1,100}$/.test(msg.method) ? msg.method : "unknown";
          record({ kind: "blocked", method });
          if (typeof msg.id === "string" || Number.isSafeInteger(msg.id)) write({ id: msg.id, error: { code: -32601, message: "Method not allowed in isolated IDE fixture" } });
          return;
        }
        if (msg.id !== undefined) {
          if (pending.has(msg.id) || pending.size >= 100) throw Error("Invalid request identity");
          pending.set(msg.id, { method: msg.method, exact: msg.params?.threadId === cfg.fixtureId });
        }
        record({ kind: "request", method: msg.method, exact: msg.params?.threadId === cfg.fixtureId });
        socket.send(JSON.stringify(msg));
      } catch { finish(true); }
    });
    rl.once("close", () => finish(false));
    process.stdout.on("error", () => finish(true));
    rl.resume();
    await done;
  } finally {
    rl?.close();
    process.stdin.pause();
    socket.dispose();
    await stop(proc);
    record({ kind: "closed", failed });
  }
  return failed ? 1 : 0;
}
module.exports = { decide, validInvocation };
if (require.main === module) main().then(code => { process.exitCode = code; }).catch(() => {
  process.stderr.write("Isolated IDE adapter failed\n"); process.exitCode = 1;
});
