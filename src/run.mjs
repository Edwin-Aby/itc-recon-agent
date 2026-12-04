// Terminal client: run the agent on one input folder, approve or deny in the terminal.
// The same session is visible live in the TrueForge dashboard.
import { createInterface } from "node:readline/promises";
import { runAgent, instructionFor } from "./agent-client.mjs";

const folder = process.argv[2];
if (!folder) {
  console.error("Usage: npm run agent -- <input folder>   e.g. npm run agent -- cases/sample_1_normal");
  process.exit(2);
}
const rl = createInterface({ input: process.stdin, output: process.stdout });
let streamed = false;

const res = await runAgent({
  instruction: instructionFor(folder),
  onEvent(ev) {
    if (ev.type === "session") console.log(`Session: ${ev.url}  (model ${ev.model})\n`);
    if (ev.type === "retry") console.log(`\n[model service error: ${ev.reason}. Retrying in ${ev.wait / 1000}s (attempt ${ev.attempt})]`);
    if (ev.type === "model.message.delta" && typeof ev.delta?.content === "string") {
      process.stdout.write(ev.delta.content);
      streamed = true;
    }
    if (ev.type === "model.message" && ev.toolCalls?.length) {
      for (const tc of ev.toolCalls) console.log(`\n→ tool: ${tc.toolInfo?.name ?? tc.function?.name} ${tc.function?.arguments ?? ""}`);
    }
  },
  async decide(call) {
    if (call.kind === "approval") {
      console.log(`\n⏸  Approval needed: ${call.name}\n${JSON.stringify(call.args, null, 2)}`);
      const a = (await rl.question("Approve? [y/N] ")).trim().toLowerCase();
      return { allow: a === "y" || a === "yes" };
    }
    console.log(`\n❓ The agent asks: ${JSON.stringify(call.args, null, 2)}`);
    return { content: await rl.question("Your answer: ") };
  },
});
rl.close();
if (!streamed && res.output) console.log(res.output);
console.log(`\n\nStatus: ${res.status}${res.message ? ` (${res.message})` : ""}`);
console.log(`Session: ${res.url}`);
if (res.metrics) console.log(`Metrics: ${JSON.stringify(res.metrics)}`);
