import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const envPath = resolve(ROOT, ".env");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2] !== "" && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

export const TRUEFORGE_URL = (process.env.TRUEFORGE_BASE_URL || "http://localhost:8790").replace(/\/$/, "");
export const MCP_PORT = Number(process.env.MCP_PORT || 8791);
export const MCP_NAME = "itc-recon";
export const AGENT_NAME = "itc-recon-agent";

export function modelConfig() {
  const p = existsSync(resolve(ROOT, "config/models.json")) ? resolve(ROOT, "config/models.json") : resolve(ROOT, "config/models.example.json");
  return JSON.parse(readFileSync(p, "utf8"));
}

export function agentManifest(model) {
  const def = JSON.parse(readFileSync(resolve(ROOT, "agent/itc-recon-agent.json"), "utf8"));
  def.manifest.model.name = model;
  return def;
}
