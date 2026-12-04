// Smoke test: call the MCP tools directly with a token, the way TrueForge would.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMcpServer } from "../src/mcp-server.mjs";

const token = "smoke-token";
await startMcpServer(8899, token);
const client = new Client({ name: "smoke", version: "1" });
await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:8899/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return (r.isError ? "ERROR " : "") + r.content[0].text;
};
console.log("tools:", (await client.listTools()).tools.map((t) => `${t.name}${t.annotations?.readOnlyHint ? "" : "*"}`).join(", "));
console.log((await call("list_inputs")).slice(0, 200));
const rec = JSON.parse(await call("reconcile", { folder: "cases/sample_1_normal" }));
console.log("status", rec.status, rec.summary, "exceptions", rec.exceptions.length, rec.exceptions[0]);
console.log((await call("reconcile", { folder: "cases/sample_3_bad_input" })).slice(0, 400));
console.log(await call("post_itc_claim", { run_id: "sample_1_normal", amount: rec.summary.eligible_itc + 500 }));
console.log(await call("post_itc_claim", { run_id: "sample_1_normal", amount: rec.summary.eligible_itc, period: "2026-11" }));
console.log(await call("post_itc_claim", { run_id: "sample_1_normal", amount: rec.summary.eligible_itc }));
console.log(await call("send_vendor_notices", { run_id: "sample_1_normal" }));
console.log(await call("preview_csv", { path: "../../secret.txt" }));
const bad = await fetch("http://127.0.0.1:8899/mcp", { method: "POST", headers: { Authorization: "Bearer wrong", "content-type": "application/json" }, body: "{}" });
console.log("wrong token ->", bad.status);
process.exit(0);
