const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isolatedEnvironment, classify } = require("../scripts/probe-shared-app-server.cjs");

test("shared app-server experiment isolates user homes, auth and proxy environment", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "car-probe-env-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = isolatedEnvironment(root, {
    PATH: "fixture-path", SystemRoot: "fixture-root",
    CODEX_HOME: "production-home", HOME: "production-home", USERPROFILE: "production-home",
    APPDATA: "production-home", LOCALAPPDATA: "production-home",
    OPENAI_API_KEY: "secret", CODEX_API_KEY: "secret", ACCESS_TOKEN: "secret",
    HTTPS_PROXY: "secret", ALL_PROXY: "secret", SSH_AUTH_SOCK: "secret",
  });
  for (const key of ["CODEX_HOME", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "XDG_CONFIG_HOME"]) {
    assert.equal(path.dirname(env[key]), root);
    assert.ok(fs.statSync(env[key]).isDirectory());
  }
  assert.equal(env.PATH, "fixture-path");
  assert.equal(env.SystemRoot, "fixture-root");
  for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "ACCESS_TOKEN", "HTTPS_PROXY", "ALL_PROXY", "SSH_AUTH_SOCK"]) assert.equal(env[key], undefined);
  assert.ok(!JSON.stringify(env).includes("production-home"));
});

test("shared app-server experiment sanitizes transport failure categories", () => {
  assert.equal(classify("a socket operation encountered a dead network (os error 10050)"), "socket_network_unavailable");
  assert.equal(classify("already has an active writer"), "writer_conflict");
  assert.equal(classify("socket directory is not private to the current user"), "socket_directory_not_private");
  assert.equal(classify("Fixture ACL setup failed"), "socket_directory_not_private");
  assert.equal(classify("C:\\private\\file EPERM secret"), "permission_denied");
  assert.equal(classify("arbitrary secret"), "other");
});
