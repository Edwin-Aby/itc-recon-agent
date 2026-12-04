// One command: start the MCP tool server, start TrueForge if it is not running,
// register models, the MCP server and the agent in TrueForge, then stay up.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { TrueForge } from "@truefoundry/trueforge-sdk";
import { ROOT, TRUEFORGE_URL, MCP_PORT, MCP_NAME, AGENT_NAME, modelConfig, agentManifest } from "./env.mjs";
import { startMcpServer } from "./mcp-server.mjs";

const log = (...a) => console.log("[start]", ...a);
const up = async () => {
  try {
    return (await fetch(`${TRUEFORGE_URL}/api/v1/models`)).ok;
  } catch {
    return false;
  }
};

const token = randomBytes(32).toString("hex");
await startMcpServer(MCP_PORT, token);
log(`MCP tool server on http://127.0.0.1:${MCP_PORT}/mcp`);

let child;
if (!(await up())) {
  const dataDir = resolve(ROOT, ".trueforge");
  mkdirSync(dataDir, { recursive: true });
  const port = new URL(TRUEFORGE_URL).port || "8790";
  log(`starting TrueForge on port ${port} (first run downloads it, this can take a minute)`);
  child = spawn("npx -y @truefoundry/trueforge@latest", {
    shell: true,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      PORT: port,
      SQLITE_PATH: resolve(dataDir, "trueforge.sqlite"),
      OUTBOUND_URL_ALLOWED_HOSTS: '["127.0.0.1","localhost"]',
      MODEL_HTTP_HEADERS_TIMEOUT_MS: "180000",
      MODEL_HTTP_BODY_TIMEOUT_MS: "300000",
    },
  });
  child.on("exit", (code) => {
    log(`TrueForge exited (${code}).`);
    process.exit(1);
  });
  const deadline = Date.now() + 180_000;
  while (!(await up())) {
    if (Date.now() > deadline) throw new Error("TrueForge did not start within 3 minutes.");
    await new Promise((r) => setTimeout(r, 1500));
  }
}
log(`TrueForge is up at ${TRUEFORGE_URL}`);

const tf = new TrueForge({ baseUrl: TRUEFORGE_URL });
async function findSavedAgent() {
  for await (const a of await tf.agents.list()) if (a.name === AGENT_NAME) return a;
}
async function removeSavedAgent() {
  const a = await findSavedAgent();
  if (a) await tf.agents.delete(a.id);
}

const cfg = modelConfig();
for (const raw of cfg.providers) {
  const missingVars = [];
  const provider = JSON.parse(
    JSON.stringify(raw).replace(/\$\{([A-Z0-9_]+)\}/g, (_, v) => {
      if (!process.env[v]) missingVars.push(v);
      return process.env[v] ?? "";
    }),
  );
  const { apiKeyEnv, ...manifest } = provider;
  const key = apiKeyEnv ? process.env[apiKeyEnv] : undefined;
  if (!key && provider.type !== "custom") missingVars.push(apiKeyEnv);
  if (missingVars.length) {
    log(`skip provider ${provider.name ?? provider.type}: ${missingVars.join(", ")} not set in .env`);
    continue;
  }
  manifest.auth = { api_key: key || "not-needed" };
  await removeSavedAgent(); // TrueForge refuses to change a provider whose models a saved agent uses; it is saved again below.
  const res = await fetch(`${TRUEFORGE_URL}/api/v1/settings/model-providers`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ manifest }),
  });
  log(`provider ${provider.name ?? provider.type}: ${res.ok ? "registered" : `failed ${res.status} ${(await res.text()).slice(0, 300)}`}`);
}

await tf.settings.mcpServers.createOrUpdate({
  manifest: {
    type: "remote",
    name: MCP_NAME,
    url: `http://127.0.0.1:${MCP_PORT}/mcp`,
    auth: { type: "header", headers: { Authorization: `Bearer ${token}` } },
    description: "GST ITC reconciliation tools: read inputs, reconcile purchase register vs GSTR-2B, draft and send supplier notices, post the ITC claim to a mock ledger.",
  },
});
log(`MCP server "${MCP_NAME}" registered`);

const available = (await tf.models.list()).data.map((m) => m.name);
const model = process.env.MODEL || (cfg.order ?? []).find((m) => available.includes(m)) || available[0];
if (!model) {
  log("No model is available. Put an API key in .env (see .env.example) or add a model in the TrueForge dashboard, then run npm start again.");
} else {
  const def = agentManifest(model);
  const found = await findSavedAgent();
  if (found) await tf.agents.update(found.id, { description: def.description, manifest: def.manifest });
  else await tf.agents.create({ name: AGENT_NAME, description: def.description, manifest: def.manifest });
  log(`agent "${AGENT_NAME}" saved with model ${model}`);
}

log("");
log(`Ready. Open ${TRUEFORGE_URL}, start a session with the "${AGENT_NAME}" agent and type, for example:`);
log('   Reconcile the input in cases/sample_1_normal');
log("Or run it from a terminal: npm run agent -- cases/sample_1_normal");
log("Keep this window open. Press Ctrl+C to stop.");

const stop = () => {
  child?.kill();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
