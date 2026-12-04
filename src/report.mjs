// Turns a reconciliation result into text: the Markdown report and vendor notices.
import { cite } from "./recon.mjs";

// Indian digit grouping (₹1,17,066.02); the sign goes before the rupee symbol (-₹250.00).
export const inr = (n) => `${Number(n) < 0 ? "-" : ""}₹${Math.abs(Number(n)).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const ORDER = ["VALUE_MISMATCH", "MISSING_IN_2B", "PROBABLE_MATCH", "MISSING_IN_PR", "MATCHED"];
const LABEL = {
  MATCHED: "Matched",
  VALUE_MISMATCH: "Value mismatch",
  PROBABLE_MATCH: "Probable match (needs confirmation)",
  MISSING_IN_2B: "In books, missing in GSTR-2B",
  MISSING_IN_PR: "In GSTR-2B, missing in books",
};

function invLine(i) {
  const p = i.purchase_register;
  const g = i.gstr2b;
  const no = p?.invoice_no ?? g?.invoice_no;
  const amounts = (s) => (s ? `taxable ${inr(s.taxable_value)}, tax ${inr(s.tax)} [${cite(s)}]` : "—");
  let line = `| ${i.supplier_gstin} | ${i.supplier_name || ""} | ${no} | ${amounts(p)} | ${amounts(g)} | ${inr(i.eligible_itc)} |`;
  return line;
}

export function markdownReport(name, r) {
  const L = [`# ITC reconciliation: ${name}`, ""];
  L.push(`Inputs: purchase register \`${r.inputs.purchase_register.file}\` (${r.inputs.purchase_register.data_rows} rows), GSTR-2B \`${r.inputs.gstr2b.file}\` (${r.inputs.gstr2b.data_rows} rows). Amounts compared within ${inr(r.tolerance_inr)}.`, "");
  if (!r.ok) {
    L.push("## Stopped: input problems", "", ...r.blocking.map((b) => `- ${b}`), "", "No reconciliation was done and nothing was posted.");
    return L.join("\n");
  }
  const s = r.summary;
  L.push(
    "## Summary",
    "",
    "| Figure | Amount | How it is worked out |",
    "|---|---|---|",
    `| ITC as per books | ${inr(s.itc_as_per_books)} | CGST+SGST+IGST of every usable purchase-register row |`,
    `| ITC as per GSTR-2B | ${inr(s.itc_as_per_2b)} | CGST+SGST+IGST of every usable GSTR-2B row |`,
    `| **Eligible ITC** | **${inr(s.eligible_itc)}** | matched invoices + the smaller tax figure of each value mismatch |`,
    `| ITC at risk | ${inr(s.itc_at_risk)} | books − eligible |`,
    "",
    `Counts: ${s.counts.matched} matched, ${s.counts.value_mismatch} value mismatch, ${s.counts.probable_match} probable match, ${s.counts.missing_in_2b} missing in GSTR-2B, ${s.counts.missing_in_pr} missing in books, ${s.counts.invalid_rows} invalid rows, ${s.counts.duplicates} duplicates.`,
    "",
  );
  for (const st of ORDER) {
    const rows = r.invoices.filter((i) => i.status === st);
    if (!rows.length) continue;
    L.push(`## ${LABEL[st]} (${rows.length})`, "", "| Supplier GSTIN | Supplier | Invoice | Books | GSTR-2B | Eligible ITC |", "|---|---|---|---|---|---|", ...rows.map(invLine));
    const notes = rows.filter((i) => i.note || i.differences);
    if (notes.length && st !== "MATCHED") {
      L.push("");
      for (const i of notes) {
        const d = i.differences ? ` Differences (books − 2B): ${Object.entries(i.differences).map(([k, v]) => `${k} ${inr(v)}`).join(", ")}.` : "";
        L.push(`- ${i.purchase_register?.invoice_no ?? i.gstr2b.invoice_no}: ${i.note ?? "amounts differ."}${d}`);
      }
    }
    L.push("");
  }
  if (r.issues.length) {
    L.push("## Rows excluded (fix and re-run)", "", "| File | Row | Problem | Reason |", "|---|---|---|---|", ...r.issues.map((x) => `| ${x.file} | ${x.row} | ${x.kind} | ${x.reason} |`), "");
  }
  if (r.warnings.length) L.push("## Warnings", "", ...r.warnings.map((w) => `- ${w}`), "");
  return L.join("\n");
}

export function vendorsNeedingNotice(r) {
  const by = new Map();
  for (const i of r.invoices) {
    if (!["MISSING_IN_2B", "VALUE_MISMATCH", "PROBABLE_MATCH"].includes(i.status)) continue;
    if (!by.has(i.supplier_gstin)) by.set(i.supplier_gstin, { supplier_gstin: i.supplier_gstin, supplier_name: i.supplier_name, invoices: [] });
    by.get(i.supplier_gstin).invoices.push(i);
  }
  return [...by.values()];
}

export function vendorNotice(v) {
  const lines = v.invoices.map((i) => {
    const p = i.purchase_register;
    if (i.status === "MISSING_IN_2B") return `- Invoice ${p.invoice_no} dated ${p.invoice_date || "(no date)"}: taxable ${inr(p.taxable_value)}, tax ${inr(p.tax)}. It does not appear in our GSTR-2B. Please report it in your GSTR-1.`;
    if (i.status === "VALUE_MISMATCH") {
      const d = Object.entries(i.differences).map(([k, val]) => `${k} differs by ${inr(val)}`).join(", ");
      return `- Invoice ${p.invoice_no}: our books show taxable ${inr(p.taxable_value)} / tax ${inr(p.tax)}, GSTR-2B shows taxable ${inr(i.gstr2b.taxable_value)} / tax ${inr(i.gstr2b.tax)} (${d}). Please confirm the correct figures and amend your GSTR-1 if needed.`;
    }
    return `- Invoice ${p.invoice_no} in our books may correspond to ${i.gstr2b.invoice_no} in GSTR-2B (${i.note}). Please confirm.`;
  });
  return [
    `To: ${v.supplier_name || "Supplier"} (GSTIN ${v.supplier_gstin})`,
    "Subject: GST input tax credit reconciliation: invoices needing your action",
    "",
    "Dear Sir/Madam,",
    "",
    "While reconciling our purchase register with GSTR-2B we found the following:",
    ...lines,
    "",
    "Until this is resolved we cannot claim the related input tax credit. Kindly correct and confirm at the earliest.",
    "",
    "Regards,",
    "Accounts team",
  ].join("\n");
}
