// MCP server exposing the reconciliation tools to TrueForge.
// Listens on 127.0.0.1 only and requires a bearer token.
import * as http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, statSync } from "node:fs";
import { resolve, relative, basename, join, isAbsolute, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { reconcile, caseFiles, cite, parseCsv, TOLERANCE } from "./recon.mjs";
import { markdownReport, vendorsNeedingNotice, vendorNotice, inr } from "./report.mjs";
import { ROOT } from "./env.mjs";

export const OUT = resolve(ROOT, process.env.OUT_DIR || "out");
const INPUT_DIRS = ["cases", "tests/cases"];
const runs = new Map();

function safePath(p) {
  const abs = isAbsolute(p) ? resolve(p) : resolve(ROOT, p);
  const rel = relative(ROOT, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`Path ${p} is outside the project folder.`);
  return abs;
}

const rel = (abs) => relative(ROOT, abs).split(sep).join("/");
// Tool results show every amount already formatted in Indian style, so the model copies
// it instead of reformatting a raw number. claim_amount stays a number for post_itc_claim.
const MONEY = new Set(["taxable_value", "taxable", "cgst", "sgst", "igst", "tax", "itc", "amount", "eligible_itc", "itc_as_per_books", "itc_as_per_2b", "itc_at_risk"]);
const json = (o) => JSON.stringify(o, (k, v) => (MONEY.has(k) && typeof v === "number" ? inr(v) : v), 1);

function listInputs() {
  const found = [];
  for (const d of INPUT_DIRS) {
    const base = resolve(ROOT, d);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      const dir = join(base, name);
      if (!statSync(dir).isDirectory()) continue;
      const csvs = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".csv"));
      if (csvs.length) found.push({ folder: rel(dir), csv_files: csvs });
    }
  }
  return found;
}

function loadRun(runId) {
  const run = runs.get(runId);
  if (!run) throw new Error(`Unknown run_id "${runId}". Call reconcile first.`);
  return run;
}

function exceptions(r) {
  return r.invoices
    .filter((i) => i.status !== "MATCHED")
    .map((i) => ({
      status: i.status,
      supplier_gstin: i.supplier_gstin,
      supplier_name: i.supplier_name,
      invoice_no: i.purchase_register?.invoice_no ?? i.gstr2b?.invoice_no,
      books: i.purchase_register && { taxable: i.purchase_register.taxable_value, tax: i.purchase_register.tax, source: cite(i.purchase_register) },
      gstr2b: i.gstr2b && { taxable: i.gstr2b.taxable_value, tax: i.gstr2b.tax, source: cite(i.gstr2b) },
      differences_books_minus_2b: i.differences,
      eligible_itc: i.eligible_itc,
      note: i.note,
    }));
}

function doReconcile({ folder, purchase_register, gstr2b }) {
  let prPath, b2bPath, name;
  if (purchase_register && gstr2b) {
    prPath = safePath(purchase_register);
    b2bPath = safePath(gstr2b);
    name = folder ? basename(safePath(folder)) : basename(resolve(prPath, ".."));
  } else if (folder) {
    const dir = safePath(folder);
    ({ purchase_register: prPath, gstr2b: b2bPath } = caseFiles(dir));
    name = basename(dir);
  } else throw new Error("Give either folder, or both purchase_register and gstr2b file paths.");

  const r = reconcile(prPath, b2bPath);
  r.inputs.purchase_register.path = rel(prPath);
  r.inputs.gstr2b.path = rel(b2bPath);
  const outDir = join(OUT, name);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "report.json"), JSON.stringify({ run_id: name, ...r }, null, 2));
  writeFileSync(join(outDir, "report.md"), markdownReport(name, r));
  runs.set(name, { name, result: r, outDir, sent: new Set(), posted: false });

  const base = { run_id: name, report_markdown: rel(join(outDir, "report.md")), inputs: r.inputs };
  if (!r.ok) {
    return json({
      ...base,
      status: "BLOCKED",
      blocking: r.blocking,
      instruction: "Do not continue. Explain each blocking problem to the user and ask how to proceed. Do not guess the missing data and do not call any action tool.",
    });
  }
  return json({
    ...base,
    status: "OK",
    tolerance_inr: TOLERANCE,
    summary: { ...r.summary, claim_amount: r.summary.eligible_itc },
    exceptions: exceptions(r),
    excluded_rows: r.issues,
    warnings: r.warnings,
  });
}

function sendNotices({ run_id, supplier_gstins }) {
  const run = loadRun(run_id);
  if (!run.result.ok) throw new Error("This run is blocked by input problems; nothing can be sent.");
  const vendors = vendorsNeedingNotice(run.result);
  const wanted = supplier_gstins?.length ? supplier_gstins.map((g) => g.toUpperCase()) : vendors.map((v) => v.supplier_gstin);
  const results = [];
  const box = join(run.outDir, "outbox");
  mkdirSync(box, { recursive: true });
  for (const g of wanted) {
    const v = vendors.find((x) => x.supplier_gstin === g);
    if (!v) {
      results.push({ supplier_gstin: g, sent: false, reason: "no open exceptions for this supplier in this run" });
      continue;
    }
    if (run.sent.has(g)) {
      results.push({ supplier_gstin: g, sent: false, reason: "already sent in this run" });
      continue;
    }
    const file = join(box, `${g}.txt`);
    writeFileSync(file, vendorNotice(v));
    appendFileSync(join(OUT, "outbox.log"), JSON.stringify({ at: new Date().toISOString(), run_id, supplier_gstin: g, file: rel(file) }) + "\n");
    run.sent.add(g);
    results.push({ supplier_gstin: g, sent: true, invoices: v.invoices.length, delivered_to: `${rel(file)} (mock outbox, no real email is sent)` });
  }
  return json({ run_id, results });
}

function postClaim({ run_id, amount, period }) {
  const run = loadRun(run_id);
  const r = run.result;
  if (!r.ok) throw new Error("This run is blocked by input problems; nothing can be posted.");
  if (run.posted) throw new Error("The ITC claim for this run is already posted; refusing to post it twice.");
  const eligible = r.summary.eligible_itc;
  if (Math.abs(amount - eligible) > TOLERANCE) {
    throw new Error(`Refused: amount ${inr(amount)} does not equal the eligible ITC ${inr(eligible)} computed from the inputs. Only the eligible ITC can be claimed.`);
  }
  if (eligible <= 0) throw new Error("Eligible ITC is zero; there is nothing to post.");
  const lines = r.invoices
    .filter((i) => i.eligible_itc > 0)
    .map((i) => ({ supplier_gstin: i.supplier_gstin, invoice_no: i.purchase_register.invoice_no, itc: i.eligible_itc, source: `${cite(i.purchase_register)}; ${cite(i.gstr2b)}` }));
  const entry = {
    id: `JE-${run_id}-${Date.now()}`,
    at: new Date().toISOString(),
    period: period || null,
    run_id,
    debit: { account: "Input tax credit (GST)", amount: eligible },
    credit: { account: "GST ITC pending reconciliation", amount: eligible },
    lines,
  };
  mkdirSync(OUT, { recursive: true });
  appendFileSync(join(OUT, "ledger.jsonl"), JSON.stringify(entry) + "\n");
  writeFileSync(join(run.outDir, "journal_entry.json"), JSON.stringify(entry, null, 2));
  run.posted = true;
  return json({ posted: true, journal_entry_id: entry.id, amount: eligible, invoice_lines: lines.length, ledger: `${rel(join(OUT, "ledger.jsonl"))} (mock ledger)` });
}

function buildServer() {
  const server = new McpServer({ name: "itc-recon", version: "0.1.0" });
  const reg = (name, description, shape, { readOnly = true, destructive = false } = {}, fn) =>
    server.registerTool(name, { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: false } }, async (args) => {
      try {
        return { content: [{ type: "text", text: await fn(args ?? {}) }] };
      } catch (e) {
        return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
      }
    });

  reg("list_inputs", "List the input folders the user has loaded (under cases/ and tests/cases/) and the CSV files in each.", {}, {}, () => json(listInputs()));
  reg(
    "preview_csv",
    "Show the header and the first rows of a CSV file with spreadsheet row numbers (header = row 1). Use it when an input looks unusual before reconciling.",
    { path: z.string().describe("Project-relative path of the CSV file."), rows: z.number().int().min(1).max(50).optional() },
    {},
    ({ path, rows = 8 }) => {
      const t = parseCsv(readFileSync(safePath(path), "utf8"));
      return t.slice(0, rows + 1).map((r, i) => `row ${i + 1}: ${r.join(" | ")}`).join("\n") + `\n(${Math.max(t.length - 1, 0)} data rows in total)`;
    },
  );
  reg(
    "reconcile",
    "Reconcile a purchase register against GSTR-2B with fixed, deterministic rules. Pass a folder containing purchase_register.csv and gstr2b.csv, or explicit paths to both files. Returns the summary figures, every exception with its source file and row, excluded rows, and any blocking input problems. Also writes report.md and report.json for the user. All figures you report must come from this result.",
    {
      folder: z.string().optional().describe("Project-relative folder with purchase_register.csv and gstr2b.csv."),
      purchase_register: z.string().optional().describe("Path to the purchase register CSV, if not using the standard name."),
      gstr2b: z.string().optional().describe("Path to the GSTR-2B CSV, if not using the standard name."),
    },
    {},
    doReconcile,
  );
  reg(
    "get_invoices",
    "List the invoices of a reconciliation run with a given status (MATCHED, VALUE_MISMATCH, PROBABLE_MATCH, MISSING_IN_2B, MISSING_IN_PR), each with its source rows.",
    { run_id: z.string(), status: z.enum(["MATCHED", "VALUE_MISMATCH", "PROBABLE_MATCH", "MISSING_IN_2B", "MISSING_IN_PR"]) },
    {},
    ({ run_id, status }) => json(loadRun(run_id).result.invoices.filter((i) => i.status === status)),
  );
  reg(
    "draft_vendor_notices",
    "Draft one notice per supplier that has invoices missing in GSTR-2B, value mismatches or probable matches. Drafting sends nothing.",
    { run_id: z.string() },
    {},
    ({ run_id }) => {
      const run = loadRun(run_id);
      if (!run.result.ok) throw new Error("This run is blocked by input problems.");
      return json(vendorsNeedingNotice(run.result).map((v) => ({ supplier_gstin: v.supplier_gstin, supplier_name: v.supplier_name, invoices: v.invoices.length, draft: vendorNotice(v) })));
    },
  );
  reg(
    "send_vendor_notices",
    "Send the drafted notices to suppliers (mock outbox; no real email). Needs the user's approval. Omit supplier_gstins to send to every supplier with open exceptions.",
    { run_id: z.string(), supplier_gstins: z.array(z.string()).optional() },
    { readOnly: false },
    sendNotices,
  );
  reg(
    "post_itc_claim",
    "Post a journal entry claiming the eligible ITC of a run into the books (mock ledger). Needs the user's approval. The amount must equal summary.claim_amount from reconcile; any other amount is refused.",
    { run_id: z.string(), amount: z.number().describe("Pass summary.claim_amount from reconcile, as a plain number."), period: z.string().optional().describe("Return period, for example 2026-11.") },
    { readOnly: false, destructive: true },
    postClaim,
  );
  return server;
}

function authorized(header, token) {
  if (!header || !token) return false;
  const a = Buffer.from(`Bearer ${token}`);
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function startMcpServer(port, token) {
  const httpServer = http.createServer(async (req, res) => {
    const host = (req.headers.host || "").replace(/:\d+$/, "");
    if (!req.url?.startsWith("/mcp")) return res.writeHead(404).end();
    if (!["127.0.0.1", "localhost"].includes(host) || !authorized(req.headers.authorization, token)) {
      return res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized." }, id: null }));
    }
    if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
    } catch {
      return res.writeHead(400).end();
    }
    const mcp = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: e.message }, id: null }));
    }
  });
  return new Promise((ok, fail) => {
    httpServer.once("error", fail);
    httpServer.listen(port, "127.0.0.1", () => ok(httpServer));
  });
}
