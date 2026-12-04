# ITC Recon Agent

**A TrueForge agent that reconciles a small business's purchase register against GSTR-2B. It tells the accountant how much input tax credit (ITC) can safely be claimed, traces every figure to a file and row, and posts the claim only after a person approves it.**

Every month, Indian businesses can claim GST input tax credit only for purchase invoices that their suppliers have reported, as shown in the GSTR-2B statement on the GST portal. Accountants match the purchase register against GSTR-2B by hand, invoice by invoice. Getting it wrong means either claiming credit you aren't entitled to (interest and penalties) or leaving money on the table. This agent does that job end to end:

1. reads both files and checks them;
2. matches every invoice with fixed, deterministic rules (code does the arithmetic, not the LLM);
3. reports the eligible ITC, the ITC at risk and every exception, each with its source row;
4. drafts notices to suppliers who must fix their filings, and **waits for approval** before sending them (mock outbox);
5. **waits for approval** before posting the ITC claim journal entry (mock ledger). The amount must equal the computed eligible ITC, or the tool refuses.

All data in this repo is synthetic. No real money, filings or emails are involved.

## Setup (7 commands)

You need Node.js 22.14 or newer, and Git.

```bash
git clone <this repo> itc-recon-agent
cd itc-recon-agent
npm install
cp .env.example .env        # Windows: copy .env.example .env, then fill in a model key
npm start                   # starts TrueForge and the tool server, registers the agent. Keep it open.
```

Then, in the TrueForge dashboard at http://localhost:8790: **Agents → itc-recon-agent → Chat**, and type

```
Reconcile the input in cases/sample_1_normal
```

Approve or deny each step in the TrueForge approval card. To run it from a second terminal instead:

```bash
npm run agent -- cases/sample_1_normal
npm test                    # scores the 13 test cases (engine only, offline, free)
```

`npm run eval` scores the 13 cases through the full agent in TrueForge. It approves every step automatically, writing only to the mock outbox and ledger.

**Models.** Fill in `.env` with the TrueFoundry credentials (`TRUEFOUNDRY_BASE_URL`, `TRUEFOUNDRY_API_KEY`, `TRUEFOUNDRY_MODEL_ID`) or a free `GEMINI_API_KEY`. `npm start` registers them in TrueForge. Every model call goes through TrueForge. To change the providers, copy `config/models.example.json` to `config/models.json`.

## Input card

The agent takes **one folder containing two CSV files**: `purchase_register.csv` (the business's books for the month) and `gstr2b.csv` (supplier-reported invoices from the GST portal, for the same month). Each file has the columns `invoice_no, invoice_date, supplier_gstin, supplier_name, taxable_value, cgst, sgst, igst`. Only invoice number, GSTIN and taxable value are required, and portal-style headers such as *GSTIN of Supplier* or *Integrated Tax* also work. Amounts are in rupees; Indian digit grouping (`1,73,141.18`) is fine. Up to 1,000 rows per file. To run it on new files, put them in a folder under `cases/` and use the same instruction. The full format, matching rules and how to work out the answer by hand are in **[RUBRIC.md](RUBRIC.md)**.

Sample inputs:

| Folder | What it shows |
|---|---|
| `cases/sample_1_normal` | A normal month: 8 invoices, 2 value mismatches with one supplier |
| `cases/sample_2_hard` | A messy month: 31 invoices, portal-style headers, Indian number format, a duplicate, an invalid GSTIN, missing invoices on both sides, a mismatch and a probable match |
| `cases/sample_3_bad_input` | GSTR-2B without a taxable value column: the agent must stop and ask, not guess |

## How it works on TrueForge

```mermaid
flowchart LR
  U[Accountant] -- instruction, approvals --> TF[TrueForge session<br/>agent loop, approvals, cost tracking]
  TF -- prompts --> M[Model via TrueForge]
  TF -- MCP tool calls --> S[itc-recon MCP server]
  S --> E[Deterministic reconciliation engine]
  E --> R[(out/&lt;case&gt;/report.md + report.json)]
  S -- after approval --> O[(mock outbox)]
  S -- after approval --> L[(mock ledger)]
```

- **Agent** (`agent/itc-recon-agent.json`): a TrueForge agent manifest with the instructions, the MCP server, `require_approval_for_tools` for the two consequential tools, `ask_user_questions` for unclear inputs, context compaction and an iteration limit.
- **MCP server** (`src/mcp-server.mjs`): seven tools. It listens on 127.0.0.1 only, needs a random bearer token issued at each start, and reads files only inside the project folder.

| Tool | Kind | What it does |
|---|---|---|
| `list_inputs` | read | lists input folders |
| `preview_csv` | read | shows a file's first rows with row numbers |
| `reconcile` | read | runs the engine; returns totals, exceptions with source rows, excluded rows, blocking problems; writes the report |
| `get_invoices` | read | lists invoices of one status |
| `draft_vendor_notices` | read | drafts supplier notices from the engine's figures |
| `send_vendor_notices` | **approval** | writes the notices to the mock outbox; never sends twice |
| `post_itc_claim` | **approval** | posts the claim to the mock ledger; refuses any amount other than the eligible ITC, a blocked run, or a second posting |

- **Engine** (`src/recon.mjs`): pure functions, with no LLM involved. The model plans, explains and asks; it never computes a number.

## Trust and safety

- Every figure comes from the engine and carries `file row N`. The agent is told never to compute or change a number.
- Bad input (a missing column, an empty file, too many rows) blocks the run. The agent explains the problem and posts nothing.
- Invalid and duplicate rows are excluded and listed, never silently fixed.
- Sending and posting need TrueForge approval. Denying works, and the agent does not retry.
- The tool server checks the claim amount itself, so even a wrong model can't post a different figure.

## Tests

- `npm test`: the 13 cases in `tests/cases/` against the engine (currently 13/13).
- `npm run eval`: the same 13 cases through TrueForge with the real agent. It checks the report figures, that the answer states the eligible ITC and cites rows, and that the claim is posted after approval and never on blocked input.

Measured on 2026-12-05 with Gemini 3.5 Flash-Lite through TrueForge: **13/13 cases passed**, 164k tokens in total (about 12.6k per case), 182 s for all 13 (about 14 s per case), 1 to 4 tool calls per case. The eval also fails any answer that writes an amount in Western grouping instead of Indian (₹1,17,066.02). On a transient model error ("high demand"), the client waits and continues the same session, up to 4 times. When a retry happened, the token figure covers only the final turn.
- `scripts/smoke-mcp.mjs`: calls the MCP tools directly and checks the guards (wrong amount, double posting, path outside the project, wrong token).
- `scripts/fake-model.mjs`: a scripted stand-in model, used only to test the TrueForge plumbing for free (`MODEL=fake/scripted`). It isn't part of the agent.

## Known limitations

- Credit notes, amendments and import-of-goods (IMPG) entries are not supported. Negative amounts are rejected as invalid rows.
- A GSTIN is checked for format only, not for its checksum or registration status.
- Two unmatched invoices from the same supplier with identical amounts are paired in file order.
- The outbox and ledger are mock files under `out/`.

## Declared reuse

Built during the Forge-a-thon finale window. It reuses patterns from our Round 1 project [ForgePilot](https://github.com/kevinmathew47/forgepilot): the TrueForge session client and approval loop, the MCP server authentication and the TrueForge start settings. It uses the open-source `@truefoundry/trueforge-sdk`, `@modelcontextprotocol/sdk` and `zod`. It was written with help from AI coding tools (Claude Code).
