// Runs one agent turn in a TrueForge session and handles pauses
// (tool approvals and ask-user questions) through a callback.
import { TrueForge, isEventDelta, mergeEventDelta } from "@truefoundry/trueforge-sdk";
import { TRUEFORGE_URL, MCP_NAME, AGENT_NAME, modelConfig, agentManifest } from "./env.mjs";

export const instructionFor = (folder) => `Reconcile the input in ${folder}`;

export async function pickModel(tf) {
  const available = (await tf.models.list()).data.map((m) => m.name);
  const cfg = modelConfig();
  return process.env.MODEL || (cfg.order ?? []).find((m) => available.includes(m)) || available[0];
}

function resolveCalls(event, events) {
  return (event.toolCalls ?? []).map((ref) => {
    const msg = events.get(ref.sourceEventId);
    const call = msg?.toolCalls?.find((tc) => tc.id === ref.id);
    let args = {};
    try {
      args = JSON.parse(call?.function?.arguments || "{}");
    } catch {}
    let name = call?.toolInfo?.name ?? call?.function?.name ?? "unknown";
    if (name === "call_tool" && args.tool_name) {
      name = args.tool_name;
      args = args.arguments ?? args.args ?? {};
    }
    return { id: ref.id, threadId: event.threadId ?? "main", name, args, kind: event.type === "tool.approval_required" ? "approval" : "response" };
  });
}

// decide(call) -> { allow: boolean, reason?: string } for approvals, or { content: string } for questions.
export async function runAgent({ instruction, decide, onEvent }) {
  const tf = new TrueForge({ baseUrl: TRUEFORGE_URL, timeoutInSeconds: 900, maxRetries: 0 });
  const model = await pickModel(tf);
  if (!model) throw new Error("No model configured in TrueForge. Fill in .env and run npm start.");
  const spec = agentManifest(model).manifest;
  const { data } = await tf.sessions.create({ agent: { spec } });
  const sessionId = data.id;
  onEvent?.({ type: "session", sessionId, url: `${TRUEFORGE_URL}/sessions/${sessionId}`, model });

  const events = new Map();
  const pending = [];
  let turnId, lastEventId;

  const consume = async (stream) => {
    for await (const ev of stream) {
      lastEventId = ev.id;
      if (ev.type === "turn.created") turnId = ev.turnId;
      if (isEventDelta(ev)) {
        const base = events.get(ev.id);
        if (base) mergeEventDelta(base, ev);
      } else events.set(ev.id, ev);
      onEvent?.(ev);
      if (ev.type === "tool.approval_required" || ev.type === "tool.response_required") pending.push(ev);
      if (ev.type === "turn.update" && ev.state?.status === "paused") return "paused";
      if (ev.type === "turn.done") {
        const st = ev.state ?? {};
        return { status: st.status === "done" ? "done" : st.status ?? "error", output: st.output?.content ?? "", message: st.message, metrics: st.metrics };
      }
    }
    return "paused";
  };

  const runTurn = async (content) => {
    let result = await consume(await tf.sessions.createTurnStream(sessionId, { input: [{ type: "user.message", content }] }, { timeoutInSeconds: 900 }));
    while (result === "paused") {
      const calls = pending.splice(0).flatMap((p) => resolveCalls(p, events));
      if (!calls.length) return { status: "error", message: "Turn paused for input this client cannot provide." };
      const answers = [];
      for (const call of calls) {
        const d = await decide(call);
        if (call.kind === "approval") {
          answers.push({ type: "user.tool_approval", threadId: call.threadId, toolCallId: call.id, approval: d.allow ? { status: "allow" } : { status: "deny", reason: d.reason ?? "Denied by the user." } });
        } else {
          answers.push({ type: "user.tool_response", threadId: call.threadId, toolCallId: call.id, content: d.content ?? "" });
        }
      }
      const resume = await tf.sessions.subscribeToTurn(sessionId, turnId, { afterEventId: lastEventId }, { timeoutInSeconds: 900 });
      await tf.sessions.createTurnEvents(sessionId, turnId, { events: answers });
      result = await consume(resume);
    }
    return result;
  };

  // A provider outage or rate limit ends the turn with an error. Continue the same session:
  // its history and tool results are kept, and the tools refuse to send or post twice.
  const TRANSIENT = /high demand|overloaded|unavailable|rate.?limit|\b429\b|\b5\d\d\b|timed? ?out|try again/i;
  let result = await runTurn(instruction);
  for (let attempt = 1; attempt <= 4 && result.status === "error" && TRANSIENT.test(result.message ?? ""); attempt++) {
    const wait = 4000 * attempt;
    onEvent?.({ type: "retry", attempt, wait, reason: result.message });
    await new Promise((r) => setTimeout(r, wait));
    result = await runTurn("The model service failed for a moment. Continue the task from where you stopped. Do not repeat actions that already succeeded.");
  }
  const toolCalls = [];
  for (const ev of events.values()) {
    if (ev.type !== "model.message") continue;
    for (const tc of ev.toolCalls ?? []) {
      let n = tc.toolInfo?.name ?? tc.function?.name;
      if (n === "call_tool") {
        try {
          n = JSON.parse(tc.function.arguments).tool_name ?? n;
        } catch {}
      }
      toolCalls.push(n);
    }
  }
  return { ...result, sessionId, url: `${TRUEFORGE_URL}/sessions/${sessionId}`, model, toolCalls };
}

export { MCP_NAME, AGENT_NAME };
