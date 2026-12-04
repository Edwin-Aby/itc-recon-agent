// Deterministic ITC reconciliation: purchase register (books) vs GSTR-2B.
// The LLM never does arithmetic; every figure in a report comes from here
// and carries the file and spreadsheet row it came from.

import { readFileSync, existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export const TOLERANCE = 1; // INR
export const MAX_ROWS = 1000;
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const COLUMNS = {
  invoice_no: ["invoiceno", "invoicenumber", "invno", "billno", "billnumber", "documentno", "documentnumber"],
  invoice_date: ["invoicedate", "date", "invdate", "billdate", "documentdate"],
  supplier_gstin: ["suppliergstin", "gstin", "gstinofsupplier", "vendorgstin", "gstinuin"],
  supplier_name: ["suppliername", "vendorname", "tradename", "legalname", "name", "partyname"],
  taxable_value: ["taxablevalue", "taxable", "taxableamount", "taxablevaluers", "taxablevalueinr"],
  cgst: ["cgst", "centraltax", "cgstamount"],
  sgst: ["sgst", "statetax", "sgstamount", "utgst", "sgstutgst", "stateuttax"],
  igst: ["igst", "integratedtax", "igstamount"],
};
const REQUIRED = ["invoice_no", "supplier_gstin", "taxable_value"];
const TAX_HEADS = ["cgst", "sgst", "igst"];

export function parseCsv(text) {
  text = text.replace(/^﻿/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
export const normInvoiceNo = (s) => String(s ?? "").toUpperCase().replace(/[\s\-\/.]/g, "");
const round2 = (n) => Math.round(n * 100) / 100;

export function parseAmount(raw) {
  const s = String(raw ?? "").replace(/₹|inr|rs\.?|,|\s/gi, "");
  if (s === "") return { value: 0, empty: true };
  if (!/^-?\d+(\.\d+)?$/.test(s)) return { value: NaN, empty: false };
  return { value: Number(s), empty: false };
}

function mapHeader(header) {
  const map = {};
  header.forEach((h, idx) => {
    const n = norm(h);
    for (const [col, aliases] of Object.entries(COLUMNS)) {
      if (map[col] === undefined && (n === norm(col) || aliases.includes(n))) map[col] = idx;
    }
  });
  return map;
}

// Parse one side. Row numbers are spreadsheet rows: header is row 1.
export function loadSide(path, label) {
  const file = basename(path);
  const out = { file, label, rows: [], issues: [], blocking: [], warnings: [], dataRows: 0 };
  if (!existsSync(path) || !statSync(path).isFile()) {
    out.blocking.push(`${label} file not found: ${path}`);
    return out;
  }
  const table = parseCsv(readFileSync(path, "utf8"));
  if (!table.length || table[0].every((h) => !h.trim())) {
    out.blocking.push(`${file} is empty (no header row).`);
    return out;
  }
  const map = mapHeader(table[0]);
  const missing = REQUIRED.filter((c) => map[c] === undefined);
  if (missing.length) {
    out.blocking.push(`${file} is missing required column(s): ${missing.join(", ")}. Found columns: ${table[0].join(", ")}.`);
    return out;
  }
  for (const h of TAX_HEADS) if (map[h] === undefined) out.warnings.push(`${file} has no ${h.toUpperCase()} column; treated as 0 on every row.`);

  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    if (cells.every((c) => !String(c).trim())) continue;
    out.dataRows++;
    const rowNo = i + 1;
    const get = (col) => (map[col] === undefined ? "" : String(cells[map[col]] ?? "").trim());
    const rec = {
      file,
      row: rowNo,
      invoice_no: get("invoice_no"),
      invoice_date: get("invoice_date"),
      supplier_gstin: get("supplier_gstin").toUpperCase(),
      supplier_name: get("supplier_name"),
    };
    const problems = [];
    if (!rec.invoice_no) problems.push("missing invoice number");
    if (!rec.supplier_gstin) problems.push("missing supplier GSTIN");
    else if (!GSTIN_RE.test(rec.supplier_gstin)) problems.push(`invalid GSTIN format "${rec.supplier_gstin}"`);
    const taxable = parseAmount(get("taxable_value"));
    if (taxable.empty) problems.push("missing taxable value");
    else if (Number.isNaN(taxable.value)) problems.push(`taxable value "${get("taxable_value")}" is not a number`);
    rec.taxable_value = taxable.value;
    for (const h of TAX_HEADS) {
      const a = parseAmount(get(h));
      if (Number.isNaN(a.value)) problems.push(`${h.toUpperCase()} "${get(h)}" is not a number`);
      rec[h] = a.value;
    }
    if (!problems.length) {
      if ([rec.taxable_value, ...TAX_HEADS.map((h) => rec[h])].some((v) => v < 0)) problems.push("negative amount (credit notes are not supported)");
      if (rec.igst > 0 && (rec.cgst > 0 || rec.sgst > 0)) problems.push("charges both IGST and CGST/SGST");
      else if (Math.abs(rec.cgst - rec.sgst) > TOLERANCE) problems.push(`CGST (${rec.cgst}) and SGST (${rec.sgst}) differ`);
    }
    if (problems.length) {
      out.issues.push({ file, row: rowNo, kind: "INVALID_ROW", invoice_no: rec.invoice_no, supplier_gstin: rec.supplier_gstin, reason: problems.join("; ") });
      continue;
    }
    rec.tax = round2(rec.cgst + rec.sgst + rec.igst);
    rec.key = `${rec.supplier_gstin}|${normInvoiceNo(rec.invoice_no)}`;
    out.rows.push(rec);
  }
  if (out.dataRows > MAX_ROWS) out.blocking.push(`${file} has ${out.dataRows} data rows; the limit is ${MAX_ROWS}.`);
  if (!out.blocking.length && out.dataRows === 0) out.blocking.push(`${file} has a header but no data rows.`);

  // Duplicates: first occurrence is used, later ones are flagged and excluded.
  const seen = new Map();
  out.rows = out.rows.filter((r) => {
    const first = seen.get(r.key);
    if (first) {
      out.issues.push({
        file,
        row: r.row,
        kind: "DUPLICATE",
        invoice_no: r.invoice_no,
        supplier_gstin: r.supplier_gstin,
        reason: `same supplier GSTIN and invoice number as row ${first.row}; excluded so the ITC is not counted twice`,
      });
      return false;
    }
    seen.set(r.key, r);
    return true;
  });
  return out;
}

const side = (r) =>
  r && { file: r.file, row: r.row, invoice_no: r.invoice_no, invoice_date: r.invoice_date, taxable_value: r.taxable_value, cgst: r.cgst, sgst: r.sgst, igst: r.igst, tax: r.tax };

const within = (a, b) => Math.abs(a - b) <= TOLERANCE;

export function reconcile(prPath, b2bPath) {
  const pr = loadSide(prPath, "Purchase register");
  const b2b = loadSide(b2bPath, "GSTR-2B");
  const blocking = [...pr.blocking, ...b2b.blocking];
  const base = {
    inputs: {
      purchase_register: { file: pr.file, path: prPath, data_rows: pr.dataRows, usable_rows: pr.rows.length },
      gstr2b: { file: b2b.file, path: b2bPath, data_rows: b2b.dataRows, usable_rows: b2b.rows.length },
    },
    tolerance_inr: TOLERANCE,
    blocking,
    warnings: [...pr.warnings, ...b2b.warnings],
    issues: [...pr.issues, ...b2b.issues],
  };
  if (blocking.length) return { ...base, ok: false, summary: null, invoices: [] };

  const invoices = [];
  const b2bByKey = new Map(b2b.rows.map((r) => [r.key, r]));
  const usedB2b = new Set();
  const unmatchedPr = [];

  for (const p of pr.rows) {
    const g = b2bByKey.get(p.key);
    if (!g) {
      unmatchedPr.push(p);
      continue;
    }
    usedB2b.add(g);
    const diffs = {};
    for (const f of ["taxable_value", ...TAX_HEADS]) if (!within(p[f], g[f])) diffs[f] = round2(p[f] - g[f]);
    const mismatch = Object.keys(diffs).length > 0;
    invoices.push({
      status: mismatch ? "VALUE_MISMATCH" : "MATCHED",
      supplier_gstin: p.supplier_gstin,
      supplier_name: p.supplier_name || g.supplier_name,
      purchase_register: side(p),
      gstr2b: side(g),
      differences: mismatch ? diffs : undefined,
      eligible_itc: mismatch ? round2(Math.min(p.tax, g.tax)) : p.tax,
    });
  }

  // Probable matches: same amounts and same GSTIN or same invoice number, but not both.
  let remainingB2b = b2b.rows.filter((g) => !usedB2b.has(g));
  const sameAmounts = (x, p) => within(x.taxable_value, p.taxable_value) && within(x.tax, p.tax);
  for (const p of unmatchedPr) {
    const pNo = normInvoiceNo(p.invoice_no);
    const g =
      remainingB2b.find((x) => x.supplier_gstin === p.supplier_gstin && sameAmounts(x, p)) ??
      remainingB2b.find((x) => normInvoiceNo(x.invoice_no) === pNo && sameAmounts(x, p));
    if (g) {
      remainingB2b = remainingB2b.filter((x) => x !== g);
      const what =
        g.supplier_gstin === p.supplier_gstin
          ? `invoice number differs ("${p.invoice_no}" in books vs "${g.invoice_no}" in GSTR-2B)`
          : `supplier GSTIN differs (${p.supplier_gstin} in books vs ${g.supplier_gstin} in GSTR-2B)`;
      invoices.push({
        status: "PROBABLE_MATCH",
        supplier_gstin: p.supplier_gstin,
        supplier_name: p.supplier_name || g.supplier_name,
        purchase_register: side(p),
        gstr2b: side(g),
        note: `${what}; confirm with the supplier before claiming`,
        eligible_itc: 0,
      });
    } else {
      invoices.push({
        status: "MISSING_IN_2B",
        supplier_gstin: p.supplier_gstin,
        supplier_name: p.supplier_name,
        purchase_register: side(p),
        gstr2b: null,
        note: "not reported by the supplier in GSTR-2B; ITC cannot be claimed until the supplier files it",
        eligible_itc: 0,
      });
    }
  }
  for (const g of remainingB2b) {
    invoices.push({
      status: "MISSING_IN_PR",
      supplier_gstin: g.supplier_gstin,
      supplier_name: g.supplier_name,
      purchase_register: null,
      gstr2b: side(g),
      note: "in GSTR-2B but not in the purchase register; check whether the purchase was received and should be booked",
      eligible_itc: 0,
    });
  }

  const count = (s) => invoices.filter((i) => i.status === s).length;
  const booksItc = round2(pr.rows.reduce((a, r) => a + r.tax, 0));
  const eligible = round2(invoices.reduce((a, i) => a + i.eligible_itc, 0));
  const summary = {
    counts: {
      matched: count("MATCHED"),
      value_mismatch: count("VALUE_MISMATCH"),
      probable_match: count("PROBABLE_MATCH"),
      missing_in_2b: count("MISSING_IN_2B"),
      missing_in_pr: count("MISSING_IN_PR"),
      invalid_rows: base.issues.filter((i) => i.kind === "INVALID_ROW").length,
      duplicates: base.issues.filter((i) => i.kind === "DUPLICATE").length,
    },
    itc_as_per_books: booksItc,
    itc_as_per_2b: round2(b2b.rows.reduce((a, r) => a + r.tax, 0)),
    eligible_itc: eligible,
    itc_at_risk: round2(booksItc - eligible),
  };
  return { ...base, ok: true, summary, invoices };
}

export function caseFiles(dir) {
  return { purchase_register: join(dir, "purchase_register.csv"), gstr2b: join(dir, "gstr2b.csv") };
}

export const cite = (s) => (s ? `${s.file} row ${s.row}` : "—");
