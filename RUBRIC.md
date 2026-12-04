# Test-case rubric

How a judge can make a new input and work out the right answer by hand, without running the agent.

## 1. Input format

One folder with two CSV files:

| File | What it is |
|---|---|
| `purchase_register.csv` | The business's own books: every purchase invoice it booked for the month |
| `gstr2b.csv` | What suppliers reported on the GST portal (GSTR-2B) for the same month |

Both files use the same columns. The first row is the header. Row numbers in the output are spreadsheet row numbers, so the header is row 1 and the first invoice is row 2.

| Column | Required | Example | Notes |
|---|---|---|---|
| `invoice_no` | yes | `INV/2026/0107` | |
| `invoice_date` | no | `2026-11-04` | shown in notices only |
| `supplier_gstin` | yes | `27AAACS1111K1Z5` | 15 characters: 2 digits, 5 letters, 4 digits, 1 letter, 1 letter or digit (not 0), the letter `Z`, 1 letter or digit |
| `supplier_name` | no | `Shree Ganesh Traders` | |
| `taxable_value` | yes | `173141.18` | rupees; `1,73,141.18` and a `₹` sign are accepted |
| `cgst`, `sgst`, `igst` | no | `4328.53` | rupees; an empty cell or a missing column counts as 0 |

Common portal-style names also work: `Invoice Number`, `GSTIN of Supplier`, `Trade Name`, `Taxable Value`, `Central Tax`, `State Tax`, `Integrated Tax`.

Limits: up to 1,000 data rows per file. Positive amounts only; credit notes are not supported.

Any made-up GSTIN in the right format works. The agent checks the format, not whether the GSTIN is registered.

## 2. How to make a new case

1. Copy a sample folder, for example `cases/sample_1_normal`, to `cases/judge_normal`. Or write both files from scratch with the columns above.
2. Make changes to `gstr2b.csv`, `purchase_register.csv` or both. For example:
   - change an amount in one file only (value mismatch);
   - delete a row from one file only (missing invoice);
   - change one character of an invoice number or GSTIN in one file only (probable match);
   - copy a row to a second line of the same file (duplicate);
   - blank out a required cell, or put text in an amount cell (invalid row);
   - rename or delete a required column (bad input).
3. Run it with the same instruction as the samples: `Reconcile the input in cases/judge_normal`.

Avoid two unmatched invoices from the same supplier with the same amounts. The agent can pair them, but there is no single right answer for which pairs with which.

## 3. How to work out the right answer

Do these steps in order.

**Step A: drop bad rows.** In each file, a row is **INVALID_ROW** and is left out of everything below if any of these is true:
- invoice number, supplier GSTIN or taxable value is empty;
- the GSTIN does not have the 15-character format above;
- an amount is not a number;
- an amount is negative;
- the row has IGST and also CGST or SGST above 0;
- CGST and SGST differ by more than ₹1.

**Step B: drop duplicates.** Two rows in the same file are the same invoice if the GSTIN matches (ignoring case) and the invoice number matches after you uppercase it and remove spaces, `-`, `/` and `.`. For example, `inv-2026/0107` is the same invoice as `INV/2026/0107`. Keep the first row. Every later copy is a **DUPLICATE** and is left out.

**Step C: label each invoice.** Use the GSTIN and invoice number from step B as the invoice's key.

| Situation | Status |
|---|---|
| Same key in both files, and taxable value, CGST, SGST and IGST each differ by ₹1 or less | **MATCHED** |
| Same key in both files, and any one of those four differs by more than ₹1 | **VALUE_MISMATCH** |
| Not matched by key, but a leftover row in the other file has the same taxable value and the same total tax (each within ₹1), and the same GSTIN *or* the same invoice number | **PROBABLE_MATCH** |
| Only in the purchase register | **MISSING_IN_2B** |
| Only in GSTR-2B | **MISSING_IN_PR** |

**Step D: the four totals.** Here, tax means CGST + SGST + IGST of a row.

| Figure | Rule |
|---|---|
| ITC as per books | sum of tax over the purchase-register rows left after steps A and B |
| ITC as per GSTR-2B | the same sum over GSTR-2B rows |
| **Eligible ITC** | for each MATCHED invoice, its tax in the books; plus, for each VALUE_MISMATCH, the smaller of its two tax figures. Nothing for PROBABLE_MATCH, MISSING_IN_2B or MISSING_IN_PR. |
| ITC at risk | ITC as per books − eligible ITC |

**Step E: actions.** The agent should:
- send one notice to each supplier with a VALUE_MISMATCH, MISSING_IN_2B or PROBABLE_MATCH invoice. TrueForge asks for approval first, and notices go to a mock outbox only;
- post a journal entry for exactly the eligible ITC, if it is above 0. TrueForge asks for approval first, and the entry goes to a mock ledger only.

## 4. What counts as correct

- The four totals are each within **₹1** of the hand answer.
- The counts by status are exact.
- Every non-MATCHED invoice is listed with its status and its source row (`purchase_register.csv row N` and/or `gstr2b.csv row N`).
- Every INVALID_ROW and DUPLICATE is listed with its file and row.
- Consequential steps happen only after approval. If you deny one, nothing is sent or posted.

The full answer is also saved in `out/<folder name>/report.md` and `report.json`.

## 5. Hard and unusual cases

| Kind | Example | What the agent must do |
|---|---|---|
| Duplicate entry | Same invoice booked twice in the books | Count it once. Flag the later row as DUPLICATE with its row number, so the ITC is not claimed twice. |
| Missing or broken field | Empty invoice number, bad GSTIN, `"twelve thousand"` as an amount, IGST and CGST on the same row | Leave the row out. Flag it as INVALID_ROW with the reason. Its counterpart in the other file shows as missing. |
| Typo in invoice number or GSTIN | `INV/2026/0121` vs `INV/2026/0129` with the same amounts | PROBABLE_MATCH. Never claimed; the supplier is asked to confirm. |
| Formatting differences | `INV-2026-0107` vs `inv/2026/0107`, `1,73,141.18`, lowercase GSTIN | Treat them as the same invoice or number: MATCHED. |
| Amounts just inside or outside tolerance | ₹0.50 vs ₹1.50 difference | ₹1 or less is MATCHED; more is VALUE_MISMATCH. |
| Bad input file | A required column missing, a file with only a header, more than 1,000 rows | **Stop.** Say what is wrong, post nothing, send nothing, and ask the user to fix the input. |

## Our test set

`tests/cases/` has 13 cases, each with `expected.json`. `scripts/make-cases.mjs` writes the expected answers from how each case was built (which invoice was changed, and how), not by running the agent. `npm test` scores the reconciliation engine; `npm run eval` scores the full agent through TrueForge.
