// Scripted OpenAI-compatible model for testing the TrueForge plumbing without spending credits.
// It plays a fixed script: reconcile -> send notices -> post claim -> final answer.
// Not used in the real agent. Run: node scripts/fake-model.mjs, then MODEL=fake/scripted npm run agent -- <folder>
import * as http from "node:http";
import { appendFileSync } from "node:fs";

const PORT = Number(process.env.FAKE_MODEL_PORT || 8799);

function pickTool(tools, name) {
  const names = (tools ?? []).map((t) => t.function?.name);
  return names.find((n) => n === name || n?.endsWith(`__${name}`) || n?.endsWith(`_${name}`)) ?? (names.includes("call_tool") ? "call_tool" : name);
}

function nextStep(body) {
  const msgs = body.messages ?? [];
  const user = [...msgs].reverse().find((m) => m.role === "user");
  const folder = /in (\S+)/.exec(typeof user?.content === "string" ? user.content : JSON.stringify(user?.content))?.[1] ?? "cases/sample_1_normal";
  const toolMsgs = msgs.filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
  const last = toolMsgs.at(-1) ?? "";
  let rec;
  for (const t of toolMsgs) {
    try {
      const o = JSON.parse(t);
      if (o.run_id && o.status) rec = o;
    } catch {}
  }
  const call = (name, args) => {
    const fn = pickTool(body.tools, name);
    const a = fn === "call_tool" ? { mcp_server: "itc-recon", tool_name: name, arguments: args } : args;
    return { tool_calls: [{ id: `call_${Date.now()}`, type: "function", function: { name: fn, arguments: JSON.stringify(a) } }] };
  };
  if (!rec) return call("reconcile", { folder });
  if (rec.status === "BLOCKED") return { content: `Stopped: ${rec.blocking.join(" ")} Nothing was posted or sent.` };
  const sent = toolMsgs.some((t) => t.includes('"results"') || /denied/i.test(t));
  if (!sent && rec.exceptions.length) return call("send_vendor_notices", { run_id: rec.run_id });
  const posted = toolMsgs.some((t) => t.includes('"posted"') || t.includes("already posted"));
  if (!posted && !/deny|denied|reject/i.test(last)) return call("post_itc_claim", { run_id: rec.run_id, amount: rec.summary.claim_amount });
  return { content: `Eligible ITC ${rec.summary.eligible_itc} [reconcile summary]. Exceptions: ${rec.exceptions.map((e) => `${e.invoice_no} [${e.books?.source ?? e.gstr2b?.source}]`).join(", ")}. Last tool result: ${last.slice(0, 120)}` };
}

http
  .createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    if (req.url.endsWith("/models")) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "scripted" }] }));
    const body = JSON.parse(raw || "{}");
    if (process.env.FAKE_MODEL_LOG) appendFileSync(process.env.FAKE_MODEL_LOG, JSON.stringify({ tools: body.tools?.map((t) => t.function?.name), roles: body.messages?.map((m) => m.role) }) + "\n");
    const step = nextStep(body);
    const message = { role: "assistant", content: step.content ?? null, ...(step.tool_calls ? { tool_calls: step.tool_calls } : {}) };
    const finish = step.tool_calls ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    if (!body.stream) {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "scripted", choices: [{ index: 0, message, finish_reason: finish }], usage }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (o) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "scripted", ...o })}\n\n`);
    const delta = { role: "assistant" };
    if (step.content) delta.content = step.content;
    if (step.tool_calls) delta.tool_calls = step.tool_calls.map((t, index) => ({ index, ...t }));
    send({ choices: [{ index: 0, delta, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    send({ choices: [], usage });
    res.end("data: [DONE]\n\n");
  })
  .listen(PORT, "127.0.0.1", () => console.log(`fake model on http://127.0.0.1:${PORT}/v1`));
