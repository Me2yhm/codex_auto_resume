"use strict";
// Local test-only Responses fixture. No outbound client or proxy.
const http = require("node:http");
const crypto = require("node:crypto");
async function createFixtureModel() {
  const prefix = "/fixture-" + crypto.randomUUID() + "/v1";
  const state = { accepted: 0, rejected: 0 };
  const listener = http.createServer(async (req, res) => {
    function reject(status) {
      state.rejected++;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end('{"error":{"message":"Fixture rejected request","type":"fixture_error"}}');
    }
    try {
      if (req.url !== prefix + "/responses" || req.method !== "POST" || req.headers.authorization) {
        req.resume(); reject(403); return;
      }
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) { reject(413); return; }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.model !== "fixture-model" || body.stream !== true || state.accepted >= 2) { reject(400); return; }
      state.accepted++;
      const id = "resp_fixture_" + state.accepted, itemId = "msg_fixture_" + state.accepted;
      const part = { type: "output_text", text: "fixture-complete", annotations: [], logprobs: [] };
      const item = { id: itemId, type: "message", role: "assistant", status: "completed", content: [part] };
      const base = { id, object: "response", created_at: Math.floor(Date.now() / 1000),
        status: "in_progress", model: "fixture-model", output: [], error: null, incomplete_details: null, parallel_tool_calls: false };
      const events = [
        { type: "response.created", response: base },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.content_part.added", item_id: itemId, output_index: 0, content_index: 0, part: { ...part, text: "" } },
        { type: "response.output_text.delta", item_id: itemId, output_index: 0, content_index: 0, delta: part.text, logprobs: [] },
        { type: "response.output_text.done", item_id: itemId, output_index: 0, content_index: 0, text: part.text, logprobs: [] },
        { type: "response.content_part.done", item_id: itemId, output_index: 0, content_index: 0, part },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { ...base, status: "completed", output: [item],
          usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3,
            output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 13 } } },
      ];
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "close" });
      events.forEach((event, sequence_number) => res.write("event: " + event.type + "\ndata: " + JSON.stringify({ ...event, sequence_number }) + "\n\n"));
      res.end();
    } catch { if (!res.headersSent) reject(400); else res.end(); }
  });
  listener.requestTimeout = 8000;
  listener.headersTimeout = 8000;
  await new Promise((resolve, reject) => { listener.once("error", reject); listener.listen(0, "127.0.0.1", resolve); });
  return { baseUrl: "http://127.0.0.1:" + listener.address().port + prefix, state,
    async close() { listener.closeAllConnections(); await new Promise(resolve => listener.close(resolve)); } };
}
module.exports = { createFixtureModel };
