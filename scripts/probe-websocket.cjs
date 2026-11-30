"use strict";
// Minimal bounded RFC 6455 transport for this developer-only probe.
// This is not a production WebSocket stack or a general-purpose client.
const crypto = require("node:crypto");
const MAX_MESSAGE = 4 * 1024 * 1024;
const MAX_HEADER = 8192;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function clientFrame(opcode, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  if (payload.length > MAX_MESSAGE || (opcode >= 8 && payload.length > 125)) throw new Error("Oversized WebSocket frame");
  const ext = payload.length < 126 ? 0 : payload.length <= 65535 ? 2 : 8;
  const frame = Buffer.alloc(2 + ext + 4 + payload.length);
  frame[0] = 0x80 | opcode;
  frame[1] = 0x80 | (ext === 0 ? payload.length : ext === 2 ? 126 : 127);
  if (ext === 2) frame.writeUInt16BE(payload.length, 2);
  else if (ext === 8) frame.writeBigUInt64BE(BigInt(payload.length), 2);
  const mask = crypto.randomBytes(4);
  mask.copy(frame, 2 + ext);
  for (let i = 0; i < payload.length; i++) frame[6 + ext + i] = payload[i] ^ mask[i % 4];
  return frame;
}

function createProbeWebSocket(input, output, { timeoutMs, onMessage, onError }) {
  let buffer = Buffer.alloc(0);
  let upgraded = false, closed = false, fragments = [], fragmentBytes = 0;
  let resolveReady, rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const key = crypto.randomBytes(16).toString("base64");
  const expectedAccept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  const timer = setTimeout(() => fail(new Error("WebSocket upgrade timed out")), timeoutMs);

  function fail(error) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    rejectReady(error);
    onError(error);
  }
  function sendFrame(opcode, payload) {
    if (!upgraded || closed) throw new Error("WebSocket not ready");
    output.write(clientFrame(opcode, payload));
  }
  function deliver(data) {
    // Reject invalid UTF-8, rather than silently altering JSON payloads.
    const message = new TextDecoder("utf-8", { fatal: true }).decode(data);
    onMessage(message);
  }
  function parseFrames() {
    while (buffer.length >= 2 && !closed) {
      const first = buffer[0], second = buffer[1];
      const opcode = first & 15, fin = (first & 128) !== 0;
      if ((first & 112) || (second & 128)) throw new Error("Invalid server WebSocket frame");
      let length = second & 127, offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2); offset = 4;
        if (length < 126) throw new Error("Noncanonical WebSocket length");
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big < 65536n || big > BigInt(MAX_MESSAGE)) throw new Error("Invalid WebSocket length");
        length = Number(big); offset = 10;
      }
      if (length > MAX_MESSAGE || (opcode >= 8 && (!fin || length > 125))) throw new Error("Oversized WebSocket message");
      if (buffer.length < offset + length) return;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      if (opcode === 8) { fail(new Error("WebSocket peer closed")); return; }
      if (opcode === 9) { sendFrame(10, payload); continue; }
      if (opcode === 10) continue;
      if (opcode === 1) {
        if (fragments.length) throw new Error("Unexpected WebSocket text frame");
        if (fin) { deliver(payload); continue; }
        fragments = [payload]; fragmentBytes = payload.length;
      } else if (opcode === 0) {
        if (!fragments.length) throw new Error("Unexpected WebSocket continuation");
        fragmentBytes += payload.length;
        if (fragmentBytes > MAX_MESSAGE || fragments.length >= 1024) throw new Error("Oversized fragmented WebSocket message");
        fragments.push(payload);
        if (fin) {
          const message = Buffer.concat(fragments, fragmentBytes);
          fragments = []; fragmentBytes = 0;
          deliver(message);
        }
      } else throw new Error("Unsupported WebSocket frame");
    }
  }
  function receive(chunk) {
    if (closed) return;
    try {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buffer.length > MAX_HEADER) throw new Error("Oversized WebSocket upgrade");
          return;
        }
        if (end > MAX_HEADER) throw new Error("Oversized WebSocket upgrade");
        const lines = buffer.subarray(0, end).toString("ascii").split("\r\n");
        const status = lines.shift();
        const headers = new Map();
        for (const line of lines) {
          const colon = line.indexOf(":");
          if (colon <= 0) throw new Error("Invalid WebSocket upgrade header");
          const name = line.slice(0, colon).trim().toLowerCase();
          if (headers.has(name)) throw new Error("Duplicate WebSocket upgrade header");
          headers.set(name, line.slice(colon + 1).trim());
        }
        if (!/^HTTP\/1\.1 101(?: |$)/.test(status) ||
            headers.get("upgrade")?.toLowerCase() !== "websocket" ||
            !headers.get("connection")?.toLowerCase().split(/\s*,\s*/).includes("upgrade") ||
            headers.get("sec-websocket-accept") !== expectedAccept ||
            headers.has("sec-websocket-extensions") || headers.has("sec-websocket-protocol")) {
          throw new Error("Invalid WebSocket upgrade");
        }
        buffer = buffer.subarray(end + 4);
        upgraded = true;
        clearTimeout(timer);
        resolveReady();
      }
      if (buffer.length > MAX_MESSAGE + MAX_HEADER) throw new Error("Oversized WebSocket buffer");
      parseFrames();
    } catch (error) { fail(error); }
  }
  input.on("data", receive);
  input.once("end", () => fail(new Error("WebSocket input ended")));
  output.once("error", () => fail(new Error("WebSocket output failed")));
  output.write([
    "GET / HTTP/1.1", "Host: localhost", "Upgrade: websocket",
    "Connection: Upgrade", "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: " + key, "", "",
  ].join("\r\n"));
  return {
    ready,
    send(message) { sendFrame(1, message); },
    dispose() { closed = true; clearTimeout(timer); rejectReady(new Error("WebSocket disposed")); input.off("data", receive); },
  };
}

module.exports = { createProbeWebSocket, clientFrame };
