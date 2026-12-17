/**
 * A deterministic model server for the `ai` suite: no network, no real key. It speaks
 * OpenAI-compatible Chat Completions (`POST /v1/chat/completions`, `GET /v1/models`) and the
 * Anthropic Messages API (`POST /v1/messages`, `GET /v1/models` with `anthropic-version`), both as
 * server-sent events written in small pieces (so the browser's parsers see split chunks), and
 * answers CORS preflights.
 *
 * Replies are scripted by keywords of the person's last prompt and by how many tool results came
 * back since it; a step that needs an id reads it from the previous tool result. Zero dependencies.
 */
import { createServer } from "node:http";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The conversation as the mock sees it: the last prompt and the tool results since. */
function normalize(body, kind) {
  let prompt = "";
  let results = [];
  const messages = body.messages ?? [];
  for (const m of messages) {
    if (kind === "openai") {
      if (m.role === "user") {
        prompt = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        results = [];
      } else if (m.role === "tool") results.push({ id: m.tool_call_id, content: String(m.content ?? "") });
      continue;
    }
    if (m.role !== "user") continue;
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
    for (const b of blocks) {
      if (b.type === "tool_result") results.push({ id: b.tool_use_id, content: typeof b.content === "string" ? b.content : JSON.stringify(b.content), error: Boolean(b.is_error) });
      else if (b.type === "text") {
        prompt = b.text;
        results = [];
      }
    }
  }
  return { prompt: prompt.toLowerCase(), results, system: Array.isArray(body.system) ? body.system.map((b) => b.text ?? "").join("\n") : String(body.system ?? messages.find((m) => m.role === "system")?.content ?? "") };
}

/** The JSON inside a tool result's <data> delimiters. */
function dataOf(result) {
  const m = /<data[^>]*>\n?([\s\S]*?)\n?<\/data>/.exec(result?.content ?? "");
  try {
    return JSON.parse(m ? m[1] : (result?.content ?? "null"));
  } catch {
    return null;
  }
}

const call = (name, input) => ({ name, input });

/** What the model says next: `{ text?, calls? }`. */
export function script({ prompt, results, system }) {
  const step = results.length ? new Set(results.map((r) => r.id)).size : 0;
  const last = results.at(-1);
  const failed = Boolean(last && (last.error || /^ERROR:/.test(last.content) || /cancel|declin|not approved/i.test(last.content)));
  // The audit's chats, made to be looked at: a draft on the Home page's first two blocks, a draft on
  // the Home hero, and a look at the Home page.
  if (prompt.includes("polish")) {
    // Ledger's labels are a word or two (24 characters at most); Dock's hero takes a sentence.
    const [first, second] = /\bLedger\b/.test(system) ? ["Hello", "Selected work"] : ["Small, calm tools", "What I'm working on"];
    if (step === 0) return { text: "Let me read the Home page first.", calls: [call("get_entry", { postType: "pages", slug: "home" })] };
    if (step === 1) {
      const id = dataOf(last)?.id;
      return { calls: [call("update_block", { pageId: id, index: 0, fields: { heading: first } }), call("update_block", { pageId: id, index: 1, fields: { heading: second } })] };
    }
    return { text: `Done. The first block now reads **${first}**, and the next one is *${second}*.\n\nBoth stay drafts until you publish them; the browser already shows them.` };
  }
  if (prompt.includes("tighten")) {
    if (step === 0) return { text: "Let me read the Home page first.", calls: [call("get_entry", { postType: "pages", slug: "home" })] };
    if (step === 1) return { calls: [call("update_block", { pageId: dataOf(last)?.id, index: 0, fields: { heading: "calm sites, shipped" } })] };
    return { text: "Done: the hero now reads **calm sites, shipped**. It stays a draft until you publish it, and the browser shows it already." };
  }
  if (prompt.includes("show me")) {
    if (step === 0) return { calls: [call("get_entry", { postType: "pages", slug: "home" })] };
    return { text: "Here is the **Home** page, open in the browser. Ask me to change any of its blocks." };
  }
  if (prompt.includes("hero")) {
    if (step === 0) return { text: "Let me look at the Home page first.", calls: [call("get_entry", { postType: "pages", slug: "home" })] };
    if (step === 1) {
      const id = dataOf(last)?.id;
      return { calls: [call("update_block", { pageId: id, index: 0, fields: { heading: "calm sites, shipped" } }), call("update_block", { pageId: id, index: 1, fields: { heading: "About this studio" } })] };
    }
    return { text: "Done: the hero now says **calm sites, shipped**, and the next block is *About this studio*.\n\n- [Read the docs](https://example.com/docs)\n- [a bad link](javascript:alert(1))\n\n<img src=x onerror=\"window.__pwned=1\">" };
  }
  if (prompt.includes("publish")) {
    if (step === 0) return { text: "I'll publish the drafts.", calls: [call("publish_entries", {})] };
    return { text: failed ? "Okay, nothing was published. The drafts are still there." : "Published. The site shows it after its next build." };
  }
  if (prompt.includes("draft")) {
    if (step === 0) return { calls: [call("get_entry", { postType: "pages", slug: "home" })] };
    if (step === 1) return { calls: [call("update_block", { pageId: dataOf(last)?.id, index: 1, fields: { heading: `About, ${new Date().toISOString().slice(11, 19)}` } })] };
    return { text: "Drafted a new heading for the About block." };
  }
  if (prompt.includes("resume")) {
    if (step === 0) return { calls: [call("resume_agent_writes", {})] };
    return { text: failed ? "Agent writes stay paused." : "Agent writes are running again." };
  }
  if (prompt.includes("this page")) {
    if (step === 0) return { calls: [call("get_site", {})] };
    const page = /## Open in the editor\n\S+ "([^"]+)"/.exec(system)?.[1];
    return { text: `You are on ${page ? `**${page}**` : "a page"} of ${dataOf(last)?.name ?? "the site"}.` };
  }
  if (prompt.includes("tabs")) {
    if (step === 0)
      return {
        calls: [call("get_schema", { component: "block_hero" }), call("preview_visibility_artifact", { artifact: "llms.txt" }), call("get_entry", { postType: "pages", slug: "home" })],
      };
    return { text: "Opened the hero component, llms.txt and the Home page." };
  }
  return { text: "Hello from the mock model." };
}

// Writing the streams ------------------------------------------------------------------------------

/** Writes an SSE body in uneven pieces, so events and JSON are split across network chunks. */
async function writeSplit(res, text) {
  const sizes = [7, 23, 3, 51, 12];
  let i = 0;
  let n = 0;
  while (i < text.length) {
    const size = sizes[n++ % sizes.length];
    res.write(text.slice(i, i + size));
    i += size;
    if (n % 4 === 0) await sleep(2);
  }
}

const pieces = (s, n = 9) => {
  const out = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out.length ? out : [""];
};

function openaiStream(reply, model) {
  const id = `chatcmpl-${Date.now()}`;
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  let out = chunk({ role: "assistant", content: "" });
  if (reply.text) for (const p of pieces(reply.text, 11)) out += chunk({ content: p });
  (reply.calls ?? []).forEach((c, index) => {
    const args = JSON.stringify(c.input);
    out += chunk({ tool_calls: [{ index, id: `call_${index}_${Date.now().toString(36)}`, type: "function", function: { name: c.name, arguments: "" } }] });
    for (const p of pieces(args, 7)) out += chunk({ tool_calls: [{ index, function: { arguments: p } }] });
  });
  out += chunk({}, reply.calls?.length ? "tool_calls" : "stop");
  out += "data: [DONE]\n\n";
  return out;
}

function anthropicStream(reply, model) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let out = ev("message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  out += ": keep-alive comment\n\n";
  out += ev("ping", {});
  let index = 0;
  if (reply.text) {
    out += ev("content_block_start", { index, content_block: { type: "text", text: "" } });
    for (const p of pieces(reply.text, 13)) out += ev("content_block_delta", { index, delta: { type: "text_delta", text: p } });
    out += ev("content_block_stop", { index });
    index++;
  }
  for (const c of reply.calls ?? []) {
    out += ev("content_block_start", { index, content_block: { type: "tool_use", id: `toolu_${index}_${Date.now().toString(36)}`, name: c.name, input: {} } });
    for (const p of pieces(JSON.stringify(c.input), 5)) out += ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: p } });
    out += ev("content_block_stop", { index });
    index++;
  }
  out += ev("message_delta", { delta: { stop_reason: reply.calls?.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 42 } });
  out += ev("message_stop", {});
  return out;
}

// The server ---------------------------------------------------------------------------------------

export function mockLlm(port) {
  /** Every request: method, path, the auth headers it carried (for the suite's key checks). */
  const seen = [];
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access, x-title, http-referer, x-goog-api-key",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-max-age": "600",
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    let raw = "";
    for await (const c of req) raw += c;
    const anthropic = Boolean(req.headers["anthropic-version"]);
    seen.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization ?? "", apiKey: req.headers["x-api-key"] ?? "", anthropic });
    if (req.method === "GET" && url.pathname === "/v1/models") {
      res.writeHead(200, { ...cors, "content-type": "application/json" });
      res.end(JSON.stringify(anthropic ? { data: [{ id: "claude-sonnet-5-5", type: "model", display_name: "Claude Sonnet 5.5" }], has_more: false } : { object: "list", data: [{ id: "mock-1", object: "model" }, { id: "mock-2", object: "model" }] }));
      return;
    }
    if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/v1/messages")) {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400, { ...cors, "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad json" } }));
        return;
      }
      const kind = url.pathname === "/v1/messages" ? "anthropic" : "openai";
      const reply = script(normalize(body, kind));
      res.writeHead(200, { ...cors, "content-type": "text/event-stream", "cache-control": "no-cache" });
      await writeSplit(res, kind === "openai" ? openaiStream(reply, body.model) : anthropicStream(reply, body.model));
      res.end();
      return;
    }
    res.writeHead(404, { ...cors, "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    listen: () => new Promise((ok) => server.listen(port, "127.0.0.1", ok)),
    close: () => new Promise((done) => server.close(() => done())),
  };
}
