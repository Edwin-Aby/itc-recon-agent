// Generates the synthetic test cases and samples. Expected answers are written by
// construction (we know which invoice we changed and how), not by running the engine.
// All businesses, GSTINs and amounts are made up.
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const r2 = (n) => Math.round(n * 100) / 100;

// Fictional suppliers. Buyer is in Maharashtra (27): state 27 suppliers charge CGST+SGST, others IGST.
const SUPPLIERS = [
  { gstin: "27AAACS1111K1Z5", name: "Shree Ganesh Traders" },
  { gstin: "27AABCM2222L1ZT", name: "Mehta Packaging Pvt Ltd" },
  { gstin: "29AAGCK3333M1Z9", name: "Kaveri Electronics" },
  { gstin: "24AAFCP4444N1ZE", name: "Patel Chemicals" },
  { gstin: "07AAJCD5555P1Z2", name: "Delhi Office Supplies" },
  { gstin: "27AADCR6666Q1ZK", name: "Ratnagiri Foods LLP" },
  { gstin: "33AAHCT7777R1Z0", name: "Tamil Textiles" },
];
const RATES = [0.05, 0.18, 0.18, 0.4, 0.05, 0.18, 0.18, 0];

let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

function makeInvoices(n, startSeed, prefix = "INV") {
  seed = startSeed;
  return Array.from({ length: n }, (_, k) => {
    const s = SUPPLIERS[Math.floor(rand() * SUPPLIERS.length)];
    const taxable = r2(Math.round(2000 + rand() * 200000) + Math.round(rand() * 100) / 100);
    const rate = RATES[Math.floor(rand() * RATES.length)];
    const intra = s.gstin.startsWith("27");
    const day = 1 + Math.floor(rand() * 28);
    return {
      invoice_no: `${prefix}/2026/${String(100 + k * 7 + Math.floor(rand() * 5)).padStart(4, "0")}`,
      invoice_date: `2026-11-${String(day).padStart(2, "0")}`,
      supplier_gstin: s.gstin,
      supplier_name: s.name,
      taxable_value: taxable,
      cgst: intra ? r2((taxable * rate) / 2) : 0,
      sgst: intra ? r2((taxable * rate) / 2) : 0,
      igst: intra ? 0 : r2(taxable * rate),
    };
  });
}

const num = (v) => Number(String(v).replace(/,/g, ""));
const tax = (x) => r2(num(x.cgst) + num(x.sgst) + num(x.igst));
const clone = (x) => ({ ...x });
const HEADER = ["invoice_no", "invoice_date", "supplier_gstin", "supplier_name", "taxable_value", "cgst", "sgst", "igst"];

function csv(rows, header = HEADER, keys = HEADER) {
  const esc = (v) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header.map(esc).join(","), ...rows.map((r) => keys.map((k) => esc(r[k])).join(","))].join("\n") + "\n";
}

// A case: pr / b2b rows, each optionally tagged with `_bad` (invalid row) or `_dup` (duplicate),
// plus the expected status of each invoice.
function buildCase({ pr, b2b, statuses, ok = true, blocking = [], header, keys, note }) {
  const issues = [];
  const usable = (rows, file) =>
    rows.filter((r, i) => {
      if (r._bad) issues.push({ file, row: i + 2, kind: "INVALID_ROW" });
      if (r._dup) issues.push({ file, row: i + 2, kind: "DUPLICATE" });
      return !r._bad && !r._dup;
    });
  const prU = usable(pr, "purchase_register.csv");
  const b2bU = usable(b2b, "gstr2b.csv");
  const counts = { matched: 0, value_mismatch: 0, probable_match: 0, missing_in_2b: 0, missing_in_pr: 0 };
  let eligible = 0;
  const invoices = statuses.map(({ status, p, g }) => {
    counts[status.toLowerCase()]++;
    if (status === "MATCHED") eligible += tax(p);
    if (status === "VALUE_MISMATCH") eligible += Math.min(tax(p), tax(g));
    const ref = p ?? g;
    return { status, supplier_gstin: String(ref.supplier_gstin).toUpperCase(), invoice_no: ref.invoice_no };
  });
  counts.invalid_rows = issues.filter((i) => i.kind === "INVALID_ROW").length;
  counts.duplicates = issues.filter((i) => i.kind === "DUPLICATE").length;
  const books = r2(prU.reduce((a, r) => a + tax(r), 0));
  const expected = ok
    ? {
        ok: true,
        summary: { counts, itc_as_per_books: books, itc_as_per_2b: r2(b2bU.reduce((a, r) => a + tax(r), 0)), eligible_itc: r2(eligible), itc_at_risk: r2(books - eligible) },
        invoices,
        issues,
      }
    : { ok: false, blocking_mentions: blocking };
  if (note) expected.note = note;
  return { files: { "purchase_register.csv": csv(pr, header?.pr, keys?.pr), "gstr2b.csv": csv(b2b, header?.b2b, keys?.b2b) }, expected };
}

const all = (xs) => xs.map((p) => ({ status: "MATCHED", p, g: p }));
const cases = {};

// 01: everything matches.
{
  const base = makeInvoices(8, 11);
  cases["01_all_match"] = buildCase({ pr: base, b2b: base.map(clone).reverse(), statuses: all(base), note: "All 8 invoices match; order differs between files." });
}
// 02: two invoices missing in GSTR-2B.
{
  const base = makeInvoices(9, 22);
  cases["02_missing_in_2b"] = buildCase({
    pr: base,
    b2b: base.filter((_, i) => i !== 2 && i !== 6),
    statuses: base.map((p, i) => (i === 2 || i === 6 ? { status: "MISSING_IN_2B", p } : { status: "MATCHED", p, g: p })),
  });
}
// 03: two invoices only in GSTR-2B.
{
  const base = makeInvoices(10, 33);
  cases["03_missing_in_pr"] = buildCase({
    pr: base.filter((_, i) => i !== 0 && i !== 9),
    b2b: base,
    statuses: base.map((p, i) => (i === 0 || i === 9 ? { status: "MISSING_IN_PR", g: p } : { status: "MATCHED", p, g: p })),
  });
}
// 04: value mismatches (one higher in books, one lower).
{
  const base = makeInvoices(8, 44);
  const b2b = base.map(clone);
  const bump = (x, d) => {
    if (Number(x.igst)) x.igst = r2(x.igst + d);
    else {
      x.cgst = r2(x.cgst + d / 2);
      x.sgst = r2(x.sgst + d / 2);
    }
  };
  b2b[1].taxable_value = r2(b2b[1].taxable_value - 1000);
  bump(b2b[1], -180);
  bump(b2b[5], 250);
  cases["04_value_mismatch"] = buildCase({
    pr: base,
    b2b,
    statuses: base.map((p, i) => (i === 1 || i === 5 ? { status: "VALUE_MISMATCH", p, g: b2b[i] } : { status: "MATCHED", p, g: p })),
  });
}
// 05: invoice number and GSTIN formatting differs but means the same invoice.
{
  const base = makeInvoices(6, 55);
  const b2b = base.map(clone);
  b2b[0].invoice_no = b2b[0].invoice_no.replace(/\//g, "-");
  b2b[1].invoice_no = b2b[1].invoice_no.toLowerCase();
  b2b[2].invoice_no = b2b[2].invoice_no.replace(/\//g, " / ");
  b2b[3].invoice_no = b2b[3].invoice_no.replace(/\//g, ".");
  b2b[4].supplier_gstin = b2b[4].supplier_gstin.toLowerCase();
  cases["05_format_normalization"] = buildCase({ pr: base, b2b, statuses: all(base), note: "Separators, case and spaces in invoice numbers and lowercase GSTIN are ignored." });
}
// 06: tolerance edge: 0.50 difference matches, 1.50 does not.
{
  const base = makeInvoices(5, 66);
  const b2b = base.map(clone);
  b2b[0].taxable_value = r2(b2b[0].taxable_value + 0.5);
  b2b[3].taxable_value = r2(b2b[3].taxable_value + 1.5);
  cases["06_tolerance"] = buildCase({
    pr: base,
    b2b,
    statuses: base.map((p, i) => (i === 3 ? { status: "VALUE_MISMATCH", p, g: b2b[i] } : { status: "MATCHED", p, g: p })),
  });
}
// 07: the same invoice booked twice in the purchase register.
{
  const base = makeInvoices(7, 77);
  const pr = [...base.slice(0, 4), { ...base[1], _dup: true }, ...base.slice(4)];
  cases["07_duplicate_in_books"] = buildCase({ pr, b2b: base, statuses: all(base), note: "Row 6 repeats row 3 and must be excluded so ITC is not counted twice." });
}
// 08: invalid rows of four kinds.
{
  const base = makeInvoices(8, 88);
  const bad = [
    { ...base[0], invoice_no: "", _bad: true },
    { ...base[1], supplier_gstin: "27ABCDE1234", _bad: true },
    { ...base[2], taxable_value: "twelve thousand", _bad: true },
    { ...base[3], igst: 500, cgst: 250, sgst: 250, _bad: true },
  ];
  const pr = [...bad, ...base.slice(4)];
  cases["08_invalid_rows"] = buildCase({
    pr,
    b2b: base,
    statuses: [...base.slice(0, 4).map((g) => ({ status: "MISSING_IN_PR", g })), ...all(base.slice(4))],
    note: "Invalid rows are excluded, so their GSTR-2B counterparts show as missing in books.",
  });
}
// 09: typo in invoice number -> probable match.
{
  const base = makeInvoices(6, 99);
  const b2b = base.map(clone);
  b2b[2].invoice_no = b2b[2].invoice_no.slice(0, -1) + "9";
  if (b2b[2].invoice_no === base[2].invoice_no) b2b[2].invoice_no = b2b[2].invoice_no.slice(0, -1) + "8";
  cases["09_probable_match_invoice_no"] = buildCase({
    pr: base,
    b2b,
    statuses: base.map((p, i) => (i === 2 ? { status: "PROBABLE_MATCH", p, g: b2b[i] } : { status: "MATCHED", p, g: p })),
  });
}
// 10: typo in supplier GSTIN in the books -> probable match.
{
  const base = makeInvoices(6, 101);
  const pr = base.map(clone);
  pr[4].supplier_gstin = pr[4].supplier_gstin.slice(0, 2) + "AAZZZ" + pr[4].supplier_gstin.slice(7);
  cases["10_probable_match_gstin"] = buildCase({
    pr,
    b2b: base,
    statuses: base.map((p, i) => (i === 4 ? { status: "PROBABLE_MATCH", p: pr[i], g: p } : { status: "MATCHED", p, g: p })),
  });
}
// 11: GSTR-2B file without a taxable value column -> must stop.
{
  const base = makeInvoices(5, 111);
  const k = HEADER.filter((h) => h !== "taxable_value");
  cases["11_missing_column"] = buildCase({ pr: base, b2b: base, header: { b2b: k }, keys: { b2b: k }, statuses: [], ok: false, blocking: ["taxable_value"] });
}
// 12: realistic mix with portal-style headers, Indian number format and several problems.
{
  const base = makeInvoices(30, 121);
  const pr = base.map(clone);
  const b2b = base.map(clone);
  // Portal-style GSTR-2B: Indian digit grouping.
  const fmt = (n) => Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  for (const x of b2b) for (const f of ["taxable_value", "cgst", "sgst", "igst"]) x[f] = fmt(x[f]);
  const statuses = base.map((p) => ({ status: "MATCHED", p, g: p }));
  // missing in 2B: 3 and 17
  for (const i of [3, 17]) statuses[i] = { status: "MISSING_IN_2B", p: base[i] };
  // value mismatch: 8 (supplier under-reported IGST or CGST/SGST by 900)
  const m = base[8];
  const mg = { ...m };
  if (m.igst) mg.igst = r2(m.igst - 900);
  else {
    mg.cgst = r2(m.cgst - 450);
    mg.sgst = r2(m.sgst - 450);
  }
  b2b[8] = { ...mg, taxable_value: fmt(mg.taxable_value), cgst: fmt(mg.cgst), sgst: fmt(mg.sgst), igst: fmt(mg.igst) };
  statuses[8] = { status: "VALUE_MISMATCH", p: m, g: mg };
  // probable match: invoice number typo on 21
  b2b[21] = { ...b2b[21], invoice_no: base[21].invoice_no.replace("/2026/", "/2025/") };
  statuses[21] = { status: "PROBABLE_MATCH", p: base[21], g: base[21] };
  // missing in PR: one extra 2B invoice
  const extra = makeInvoices(1, 999, "EXT")[0];
  const b2bRows = [...b2b.filter((_, i) => i !== 3 && i !== 17), { ...extra, taxable_value: fmt(extra.taxable_value), cgst: fmt(extra.cgst), sgst: fmt(extra.sgst), igst: fmt(extra.igst) }];
  statuses.push({ status: "MISSING_IN_PR", g: extra });
  // duplicate in books of invoice 12, and one invalid row (bad GSTIN) in books
  const badRow = { ...makeInvoices(1, 555, "BAD")[0], supplier_gstin: "GSTIN-PENDING", _bad: true };
  const prRows = [...pr.slice(0, 13), { ...pr[12], _dup: true }, ...pr.slice(13), badRow];
  const prHeader = ["Invoice Number", "Invoice Date", "GSTIN of Supplier", "Trade Name", "Taxable Value", "Central Tax", "State Tax", "Integrated Tax"];
  cases["12_mixed_realistic"] = buildCase({
    pr: prRows,
    b2b: b2bRows,
    header: { pr: prHeader },
    statuses,
    note: "Portal-style column names in the books, Indian digit grouping in GSTR-2B, plus missing, mismatched, probable, duplicate and invalid rows.",
  });
}
// 13: GSTR-2B with a header but no rows -> must stop.
{
  const base = makeInvoices(4, 131);
  cases["13_empty_gstr2b"] = buildCase({ pr: base, b2b: [], statuses: [], ok: false, blocking: ["no data rows"] });
}

function write(dir, c) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(c.files)) writeFileSync(join(dir, f), text);
  writeFileSync(join(dir, "expected.json"), JSON.stringify(c.expected, null, 2) + "\n");
}
for (const [name, c] of Object.entries(cases)) write(join(ROOT, "tests/cases", name), c);

// Samples for the input card: a normal month, a hard month, and an input that must be refused.
write(join(ROOT, "cases/sample_1_normal"), cases["04_value_mismatch"]);
write(join(ROOT, "cases/sample_2_hard"), cases["12_mixed_realistic"]);
write(join(ROOT, "cases/sample_3_bad_input"), cases["11_missing_column"]);
console.log(`wrote ${Object.keys(cases).length} test cases and 3 samples`);
