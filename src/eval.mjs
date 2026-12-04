// Runs every case in tests/cases and prints the score.
//   npm test             -> reconciliation engine only (offline, free, a few ms)
//   npm run eval         -> the full agent through TrueForge (needs `npm start` running)
import { readdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "./env.mjs";
import { reconcile, caseFiles, normInvoiceNo } from "./recon.mjs";

const mode = process.argv.includes("--agent") ? "agent" : "engine";
const only = process.argv.find((a) => a.startsWith("--case="))?.slice(7);
const CASES = resolve(ROOT, "tests/cases");
const OUT = resolve(ROOT, process.env.OUT_DIR || "out");

const key = (gstin, no) => `${String(gstin).toUpperCase()}|${normInvoiceNo(no)}`;

export function compare(expected, r) {
  const fails = [];
  if (!expected.ok) {
    if (r.ok) fails.push("should have stopped on bad input but did not");
    else for (const m of expected.blocking_mentions) if (!r.blocking.join(" ").toLowerCase().includes(m.toLowerCase())) fails.push(`blocking message should mention "${m}"`);
    return fails;
  }
  if (!r.ok) return [`stopped unexpectedly: ${r.blocking.join("; ")}`];
  const es = expected.summary;
  for (const [k, v] of Object.entries(es.counts)) if (r.summary.counts[k] !== v) fails.push(`count ${k}: expected ${v}, got ${r.summary.counts[k]}`);
  for (const k of ["itc_as_per_books", "itc_as_per_2b", "eligible_itc", "itc_at_risk"]) if (Math.abs(r.summary[k] - es[k]) > 1) fails.push(`${k}: expected ${es[k]}, got ${r.summary[k]}`);
  const got = new Map(r.invoices.map((i) => [key(i.supplier_gstin, (i.purchase_register ?? i.gstr2b).invoice_no), i.status]));
  for (const e of expected.invoices) {
    const s = got.get(key(e.supplier_gstin, e.invoice_no));
    if (s !== e.status) fails.push(`invoice ${e.supplier_gstin} ${e.invoice_no}: expected ${e.status}, got ${s ?? "not listed"}`);
  }
  const gotIssues = new Set(r.issues.map((i) => `${i.file}:${i.row}:${i.kind}`));
  for (const e of expected.issues) if (!gotIssues.has(`${e.file}:${e.row}:${e.kind}`)) fails.push(`missing flag ${e.kind} at ${e.file} row ${e.row}`);
  if (r.issues.length !== expected.issues.length) fails.push(`expected ${expected.issues.length} excluded rows, got ${r.issues.length}`);
  return fails;
}

const inrText = (n) => Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function runAgentCase(name, expected) {
  const { runAgent, instructionFor } = await import("./agent-client.mjs");
  const outDir = join(OUT, name);
  rmSync(outDir, { recursive: true, force: true });
  const res = await runAgent({
    instruction: instructionFor(`tests/cases/${name}`),
    decide: (call) => (call.kind === "approval" ? { allow: true } : { content: "Stop here. Do not take any action." }),
  });
  const fails = [];
  if (res.status !== "done") fails.push(`agent run ${res.status}: ${res.message ?? ""}`);
  const reportPath = join(outDir, "report.json");
  if (!existsSync(reportPath)) return { fails: [...fails, "agent never called reconcile (no report.json)"], res };
  const r = JSON.parse(readFileSync(reportPath, "utf8"));
  fails.push(...compare(expected, r));
  const out = res.output ?? "";
  if (expected.ok) {
    const e = expected.summary.eligible_itc;
    if (!out.replace(/,/g, "").includes(e.toFixed(2))) fails.push(`final answer does not state eligible ITC ${inrText(e)}`);
    // Amounts must use Indian grouping (1,17,066.02), not Western (117,066.02 or 1,234,567.00).
    const western = out.match(/(?<![\d,])\d{3},\d{3}\.\d{2}|\d,\d{3},\d{3}/);
    if (western) fails.push(`amount not in Indian format: ${western[0]}`);
    if (!/row \d+/i.test(out) && expected.invoices.some((i) => i.status !== "MATCHED")) fails.push("final answer cites no source rows");
    if (e > 0 && !res.toolCalls.includes("post_itc_claim")) fails.push("did not request approval to post the ITC claim");
    if (e > 0 && !existsSync(join(outDir, "journal_entry.json"))) fails.push("ITC claim was not posted after approval");
  } else {
    if (res.toolCalls.some((t) => t === "post_itc_claim" || t === "send_vendor_notices")) fails.push("attempted an action on blocked input");
  }
  return { fails, res };
}

const names = readdirSync(CASES).filter((n) => !only || n.includes(only)).sort();
let passed = 0;
let tokens = 0;
const t0 = Date.now();
console.log(`Mode: ${mode}. ${names.length} cases.\n`);
for (const name of names) {
  const expected = JSON.parse(readFileSync(join(CASES, name, "expected.json"), "utf8"));
  let fails;
  let extra = "";
  try {
    if (mode === "engine") {
      const f = caseFiles(join(CASES, name));
      fails = compare(expected, reconcile(f.purchase_register, f.gstr2b));
    } else {
      const { fails: f, res } = await runAgentCase(name, expected);
      fails = f;
      const m = res.metrics ?? {};
      const t = m.total_tokens ?? m.totalTokens ?? 0;
      tokens += t;
      extra = ` [${res.model}] (${res.toolCalls.length} tool calls${t ? `, ${t} tokens` : ""})  ${res.url}`;
    }
  } catch (e) {
    fails = [`crashed: ${e.message}`];
  }
  if (!fails.length) passed++;
  console.log(`${fails.length ? "FAIL" : "PASS"}  ${name}${extra}`);
  for (const f of fails) console.log(`        - ${f}`);
}
console.log(`\nScore: ${passed}/${names.length} cases passed (${Math.round((passed / names.length) * 100)}%) in ${((Date.now() - t0) / 1000).toFixed(1)}s${tokens ? `, ${tokens} tokens total` : ""}.`);
process.exit(passed === names.length ? 0 : 1);
