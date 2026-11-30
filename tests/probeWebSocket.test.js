const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const crypto = require("node:crypto");
const { createProbeWebSocket, clientFrame } = require("../scripts/probe-websocket.cjs");

function serverFrame(opcode, text, fin = true) {
  const data = Buffer.from(text);
  assert(data.length < 126);
  return Buffer.concat([Buffer.from([(fin ? 128 : 0) | opcode, data.length]), data]);
}
function fixture(t) {
  const input = new PassThrough(), output = new PassThrough();
  const writes = [], messages = [], errors = [];
  output.on("data", chunk => writes.push(chunk));
  const socket = createProbeWebSocket(input, output, {
    timeoutMs: 1000, onMessage: x => messages.push(x), onError: x => errors.push(x),
  });
  socket.ready.catch(() => {});
  t.after(() => { socket.dispose(); input.destroy(); output.destroy(); });
  const request = writes.shift().toString("ascii");
  assert.match(request, /^GET \/ HTTP\/1\.1\r\n/);
  const key = request.match(/Sec-WebSocket-Key: (.+)\r\n/)[1];
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  const header = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n";
  return { input, output, writes, messages, errors, socket, header };
}

test("probe WebSocket validates upgrade, masks outbound frames, and reads fragmented responses", async t => {
  const h = fixture(t);
  const header = Buffer.from(h.header);
  h.input.write(header.subarray(0, 20));
  h.input.write(Buffer.concat([header.subarray(20), serverFrame(1, '{"id":', false)]));
  await h.socket.ready;
  h.socket.send('{"method":"initialize"}');
  const frame = h.writes.shift();
  assert.equal(frame[0], 0x81);
  assert.equal(frame[1] & 128, 128);
  const data = Buffer.from(frame.subarray(6));
  for (let i = 0; i < data.length; i++) data[i] ^= frame[2 + i % 4];
  assert.equal(data.toString(), '{"method":"initialize"}');
  h.input.write(serverFrame(9, "ping"));
  assert.equal(h.writes.shift()[0], 0x8a);
  h.input.write(serverFrame(0, "1}"));
  assert.deepEqual(h.messages, ['{"id":1}']);
  assert.equal(h.errors.length, 0);
});

test("probe WebSocket refuses invalid HTTP upgrade and masked server frames", async t => {
  const bad = fixture(t);
  bad.input.write(bad.header.replace(/Sec-WebSocket-Accept: .+/, "Sec-WebSocket-Accept: invalid"));
  await assert.rejects(bad.socket.ready, /Invalid WebSocket upgrade/);
  assert.equal(bad.errors.length, 1);
  const h = fixture(t);
  h.input.write(h.header);
  await h.socket.ready;
  h.input.write(clientFrame(1, "{}"));
  assert.match(h.errors[0].message, /Invalid server/);
  assert.deepEqual(h.messages, []);
});
