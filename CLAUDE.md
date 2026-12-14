# SurelyHMS — working notes

Real-time hospital information system built from the Stitch design export in
`design-source/`. Read `README.md` first; this file is the short version for
anyone (or anything) editing the code.

## Layout
- `server/` — Express + `node:sqlite` + `ws`. No native modules, no build step.
- `client/views/*.html` — **generated** by `npm run convert`. Do not hand-edit;
  change `tools/convert.mjs` or the design source instead.
- `client/src/views/*.js` — one controller per screen. These own all data.
- `client/src/views/_kit.js` — the page kit. New screens should be assembled
  from `page()`, `card()`, `tableCard()`, `filterBar()`, `kpiRow()`, `live()`.

## Rules that matter
- **Four independent state axes.** `encounters.stage`, `encounters.payment_status`,
  `orders.status` and `sync_queue.status` never infer one another.
- **Emergency is never gated on money.** `callGate()` in `server/lib.js`.
- **One consultation bill per visit.** Collection is a separate act from billing.
- **Every mutation goes through `emit()`** in `server/lib.js` so the audit row,
  the sync queue entry and the realtime publish happen together. One act that writes many audit rows
  (a posted stock count) passes `quiet` on all but the last, so the screens are told once.
- **Colour is never the only signal.** Use `pill()` from `ui.js`.
- **Double-entry books.** Money only moves through `server/payments.js` (collect,
  settle, refund) and posting rules in `server/accounting.js`. Never insert
  `journal_lines` directly; `recalcBill()` re-syncs a bill's revenue postings.
  Money received lives in `payments`; payer / free / due live in `bill_settlements`.
- **One print sheet for every money paper.** Bills (OP, lab, scan, procedure, pharmacy, in-patient), receipts, advance
  receipts, refund vouchers, visit bills, issue slips and insurance statements are all built in `client/src/bill-print.js`:
  every line item listed, advances / payments / refunds apart. Never add another bill layout. A receipt's type comes from
  `tagPayments()` / `tagReceiptRows()` in `server/payments.js` and is shown with `receiptKind()` from `ui.js`.
- **A short bill is one half sheet.** `fitSheet()` in `client/src/bill-print.js` measures the sheet: half an A4 sheet (A5 landscape)
  when it fits, the same half sheet printed a little smaller — never below 80% (`--half-zoom`, read on the half sheet only) — when it
  is a little too tall, a full A4 page otherwise; `fitPaper()` only chooses the paper. The sheet is measured at the width it prints
  at — `HALF_WIDTH = 192` there and the 210 mm body less 9 mm each side in `printDocument()` (`client/src/ui.js`) change together,
  and only the bill sheet (`.bp`) gets that body: every other paper chosen on the half sheet keeps its 190 mm — and only once the
  letterhead logo is there (`sheetReady()`, awaited by `showDoc()`). The terms of a pharmacy bill are small print under the amount
  in words; the remark typed at the counter is a line of its own at the ordinary size. The stay bill printed with the discharge
  papers (`printStay()`) is never made smaller. Nothing is ever cut off to fit.
- **A receipt lists what it was taken for, a bill lists everything.** Lines saved together carry `bill_items.charge_group`, the
  money taken for them `payments.charge_group` (billing page on a running stay, "Add charges" on a bill, a medicine issue to an
  in-patient); `receiptCharges()` in `server/receipt-charges.js` is the one place that reads the link (`paid_for` on
  `GET /payments/:id/receipt`). An advance or a payment on account of an in-patient bill prints no charge lines. A wrong key never
  refuses money. `tools/receipt-charges-test.mjs` keeps it.
- **One sheet for every report.** The table on screen, the print, the Excel file and the CSV of a report are all drawn in
  `client/src/report-sheet.js` from one result of `runReport()` (`server/reports.js`): numbers, dates and bill numbers never wrap,
  zero money is a dash on paper and empty in a file, an empty report has no total line, and every print carries the filters chosen
  (`filters_text`). Never add another report table, print or export. A folded report marks its rows `_head` / `_in`.
- **A figure on a dashboard opens the list behind it** with `openReport()`, and the list adds up to the figure. Who may open
  such a list comes from `DASH_LISTS` in `server/reports.js`; `tools/report-sheet-test.mjs` keeps figure and list together.
- **The pharmacy sales report is the register behind "Sales today (net)":** `pharmacy_sales` in `server/report-defs.js` reads the
  pharmacy lines the pharmacy board reads, by the day of the line. One line a sale (a pharmacy bill, or one issue to an in-patient —
  its `charge_group`), a return a line of its own in minus; the tax of a line comes from `itemMoney()`, and
  Billed − Discount + Round Off + Tax = Net on every line. `tools/report-open-test.mjs` keeps board and report together.
- **A line that names something opens it, through one handler:** `client/src/open-line.js`. A report line carries its target from the
  server (`row._open`, decided only in `server/report-open.js`); a total opens one of the hidden lists of `server/report-lists.js`,
  narrowed by `x_*` keys (read as `q.x`, named on the print by `narrowedText()`). Every other table is read as it is drawn: its codes
  (patient id, bill, receipt, IP number, visit, voucher, GRN, order) are resolved by right in `server/open-line.js` (`POST /open/resolve`).
  A code written in a heading or a card is read the same way (never the record the screen is itself about; a press there asks first
  when leaving would lose something typed and not saved). An IP number opens the bill of that stay, a patient id the patient record.
  Never write a click handler for this in a view — a code on the line, a row's own Open button, `data-pt` from `renderRows()` or
  `opens()` on an element is enough. The list adds up to the figure, a figure of nothing opens nothing, what is offered can be opened by
  that login, and no list query uses the value `all` (the browser's `qs()` drops it); `tools/report-open-test.mjs` keeps it.
- **A charge line is read in one place for the reviews:** `chargeLines()` in `server/report-mgm.js` (whose bill, OP or IP, doctor,
  referred by, billed by, category) — the category-wise and doctor-wise reports read it there in every type, and a summary line
  opens the same report in its detailed type.
- **A charge on a stay counts under the doctor who ordered it:** the consultant by default, or the duty / emergency doctor chosen
  on the billing page (bill type IP) or in the ward's charge window. Only a doctor other than the one the stay counts under is
  kept (`bill_items.doctor_id`, `admission_charges.doctor_id` for every day of a running charge), and its revenue and discount
  postings carry it (`journal_lines.doctor_id`, written only by `syncBillAccounting()`). Every doctor-wise reading of charge lines
  or of the books takes the doctor from `server/line-doctor.js` (`LINE_DOCTOR`, `POSTING_DOCTOR`); a reading of whole bills keeps
  the bill's doctor. A charge's doctor is changed afterwards only with a reason (`PATCH /bills/:id/items/:itemId/doctor`), never on
  a medicine line. `tools/line-doctor-test.mjs` keeps the figures and their lists together.
- **A report built on the Report Builder screen never carries SQL.** It is a choice from `DATASETS` in `server/report-builder.js`
  (reception: visits, patients, stays, bills, charge lines, receipts; laboratory: lab tests, result values of released reports, consumables used;
  scans and X-ray: scans from order to released report; pharmacy:
  sale lines, stock, GRN lines, GRNs, stock movements, transfers, returns to suppliers, medicines; accounts: ledger postings, expenses,
  bills and receipts of every desk, payer / free / due amounts, supplier payments, refunds): columns, conditions, a grouping with sums, the
  reader's filters, order and length — all checked by `cleanDefinition()` and applied to the lines in JavaScript. It is kept in
  `custom_reports`, runs through `runReport()` as `custom_<id>` (same sheet, print, files, lines that open by right), and a summary line
  opens the same report as a list (`x_flat`, `x_ga`, `x_gb`). A field that holds a code (stage, status, payer, payment mode) is a `C()` field: it is
  shown in words everywhere (`words()`), and a condition kept with the code means the same. A data set belongs to a desk (`desk`): a reception data set never reads a pharmacy
  bill, and its report may only be given to its own right (`reports.reception`, `reports.lab`, `reports.imaging`, `reports.pharmacy`, `finance.view`) or a narrower
  circle (`RIGHTS`, `rightsOf()`); the books are for accounts and administrators only. To offer more, add a data set there — never a free query.
  Building needs `report_builder.write` (the ready role is `reports_officer`, given by an administrator only; `admin.write` builds too), and a
  login builds, changes and removes only reports of data sets it may itself read (`mayBuildFrom()`) — the right to build shows nobody
  anything new. Every change is audited. `tools/report-builder-test.mjs` keeps it.
- **A report written in code is tailored, never rewritten, from the screen:** `server/report-tailor.js` keeps in `report_tailoring` a
  name, a menu place, a narrower circle (`tailorRights()`), the columns shown (order, headings — `shapeColumns()` after the run) and the
  filters a reader is spared, or switches it off; `findReport()` / `catalog()` in `server/reports.js` read it through `tailor()`. The
  reading, the figures and the totals never change, and the print still names a filter a line asked for. A hidden list is never
  tailored; a report in `DASH_LISTS` keeps its readers and stays on. Same right as building (`mayTailor()`); Restore deletes the choice.
- **The running bill of a stay is read in one place:** `stayAccount()` in `server/stay-account.js` (every bed and room, theatre
  cases, daily and added charges, each bill line by day, receipts), drawn in the patient record by `client/src/stay-account.js`.
  It is a screen, not a paper. A bed left before its first bed-day began is never billed (`NOT_BEGUN` in `server/ipd-charges.js`);
  a theatre case is billed on the running bill of the patient's open stay.
- **A daily charge is corrected as one line:** in Edit bill a charge of the stay shows its days, rate and discount;
  `PATCH /bills/:id/charges/:chargeId` keeps the first days, waives the later ones (never deleted), ends a running charge after the
  last day kept (`endChargeAfterDays()`), sets one rate for the days kept and the days to come, and shares the discount over the days.
  An advance or payment on account of a running stay never locks its lines (`moneyLocksLine()` in `server/routes/billing.js`); a payer /
  due / free entry, a discharged stay, or money taken for the line itself (its `charge_group`) still does. `tools/billing-corrections-test.mjs` keeps it.
- **"Add charge" on a stay is the normal billing page** (`newBill()` in `client/src/views/bills.js`, bill type IP) for any login that may
  raise a bill: what is paid there is a payment of the bill, the rest stays due. Only ward logins get the small window (`addChargeForm()`).
  Reception forms of a stay (admission form, estimate, consent, feedback) are built in `client/src/admission-forms.js`; the form types are
  checked in `server/routes/ipd.js`, and an estimate is a paper — it never adds a charge.
- **A bill raised on its own is tied to the present visit or to no visit** — never to a cancelled visit, never to a stay that has
  ended (`billVisitLink()` in `server/bill-visit.js`, checked in `POST /bills`; the billing page offers only `presentVisit()`).
  An in-patient bill belongs to a running stay; nothing is ordered on a finished stay.
- **Stock enters only through a GRN into Central**, and reaches other locations
  only by `stock_transfers`. Quantities are in dispensing units.
- **Where a medicine's stock sits is read in one place:** `stockWhere()` in `server/stock-where.js` — the usable units (above zero,
  not expired) in the asking store and in every other, what is asked for the store and what is on its way. The dispensing counter
  sells from one store only (OP, or IP while an admitted patient is served): a medicine that store lacks is shown with the store
  that holds it and is moved there with `newTransfer()` opened over the bill — the bill is never left; a sale the store cannot give
  is refused naming that store (`insufficient_stock`), and nothing is billed. Which transfer brings it is told only to
  `inventory.view`. The bill is cleared when the next patient is served from the other store. A loaded prescription belongs to its
  patient: it is unloaded when another patient becomes the customer (lines typed by hand stay), a line of it is given only to that
  patient (`prescription_patient_mismatch`), a line the pharmacist lowered or removed is never grown back, and only the move the
  pharmacist made at this counter and that was received puts a waiting line on the bill — stock that arrives any other way is shown
  with "Add to the bill". `tools/stock-move-test.mjs` keeps it.
- **Stock on an open bill is kept for that bill.** The counter tells the server what its bill holds each time it changes
  (`PUT /pharmacy/counter-hold`, a key of its own per open counter); `server/counter-holds.js` keeps it in memory — working state,
  never a record, no audit row. Every reading a counter sells from is asked with its `hold_key` and is the stock less what the open
  bills of the other counters hold (`GET /pharmacy/medicines`, `/batches`, `/stock-where` → `on_other_bills`); a reading without the
  key is the stock as it is. First come, first kept: a counter asking for held units is given what is left and told who holds the
  rest, and `dispense()` takes no unit kept for another bill (`insufficient_stock`, `on_other_bills`). A completed, held or cancelled
  bill, a counter that is left, one that goes silent, and a bill nobody touched for `counter_hold_minutes` give the stock back.
  **One batch is one line on a bill**, and a line never holds more than its batch gives: more of it grows the line, the rest comes
  from the next batch (first expiry first), and what the store cannot give is said with the store that holds it.
  A direct move from the counter ("Transfer now") is for a login with `inventory.approve` (in-charge, administrator); any other login
  moves stock as an emergency transfer with a reason, or asks. `tools/counter-hold-test.mjs` keeps it.
- **The billing desks share their aids:** `client/src/desk-aids.js` — the keys (F2 search, F3 patient, F4 payment, F8 hold at the
  pharmacy, F9 save; `deskKeys()` acts only for the desk in front) and the "cash given / change to return" box (`wireCashGiven()`),
  at the pharmacy counter, on the billing page (`newBill()`) and in the payment window. The layout of both billing screens stays as it
  was — total and payment under the lines (a side panel was tried and taken back on the owner's word, 14 Dec 2026).
  **A window's listeners hang on its own dialog, never on `#modal-root`** — that
  node outlives the window, and a cancelled payment window once saved its payment from the next one.
- **One approval completes a stock transfer** while `transfer_one_step` is on (the owner's word, 14 Dec 2026): a step asked with
  `complete` — approve, an emergency transfer with its reason, or issue — runs to received in one transaction (`moveTransfer()` in
  `server/routes/inventory.js`), and `now` on `POST /pharmacy/transfers` raises and moves in one act. Who may approve does not
  change; a line the sending store cannot give refuses the whole act and leaves nothing behind. Switched off, every step is its own act.
  A transfer is in whole units (`whole_units_only`; a quantity finer than stock is kept in is never moved). The window sends one
  `request_key` with every save of it, so a save sent twice is one transfer. An emergency move is approved afterwards by someone
  other than the login that made it, unless `transfer_self_approve` is on.
- **A stock count comes in as a file and is posted all together.** The Stock Adjustment page only reads the file
  (`client/src/xlsx.js`: `.xlsx`, Excel 2003 XML, CSV; columns found by their headings); `checkCount()` in `server/routes/pharmacy.js`
  judges every line the same way for the preview and for the posting, and `writeAdjustment()` is the one place a correction is
  written (the batch, the stock ledger, the books); the audit row is `emit()` in each route and the notices are `tellStockLoss()`.
  A line that cannot be posted is named with its reason and left; the others are posted together or not at all, and stock that
  changed since the sheet was made is counted again. The lines of one count that add stock are one correction for
  `stock_gain_limit` (0: always the in-charge); a batch of a voided GRN takes no stock; a quantity written with a decimal comma is
  refused in words, never read ten times too large. The count sheet is an import sheet, not a report.
  `tools/stock-count-test.mjs` keeps it with files saved by Excel (`tools/fixtures/stock-count/`).
- **Audit with before/after.** Pass `detail: { before, after, reason }` to `emit()`.
- **Hospital operating mode** (`server/operating-mode.js`) drives `workflow_*`; only `hospital_mode.manage`
  changes it (`/admin/operating-mode`). Read paper/portal with `paperAllowed()` / `digitalAllowed()`.
- **Order axes:** `order_source`, `order_dest`, `auth_status`, `result_stage` sit beside `orders.status`;
  triggers in `migrations-upgrade.js` keep them current. Money status is always read from the bill.
- **Outsourced work never adds a patient charge.** Centre bills post through `postOutsourceInvoice()`;
  outside reports are accepted by version and always shown as the centre's report.
- **A lab part result is not a report.** `orders.status = 'reported'` means some values are typed and nothing is released;
  only `verified` / `completed` are read outside the lab (doctor, ward, portal, prints). A released report changes only by
  amendment: `lab.verify`, a reason, the earlier version kept.
- **Desk limits are settings, not code:** `stock_gain_limit`, `second_person_above`, `session_max_hours`, `password_min_length`.
  Passwords pass `server/password-policy.js`.
- **There is no ceiling on a discount** (removed on the owner's word, 9 Dec 2026). A login with `billing.discount` gives any discount up to
  the charges that can be discounted, with a reason and who approved it (`approveDiscount()` in `server/discount-policy.js`); pharmacy
  lines never take one. Do not bring a discount limit back unless asked.
- **MRI is not offered** — no active MRI service, rate or reactivation.
- **Counselling transcription is local.** whisper.cpp lives in `whisper/` (or `WHISPER_DIR`):
  `bin/Release/whisper-cli.exe` + `models/ggml-small.bin`. Audio stays in `data/counselling`, never static.
- **An edit window saves through `saveEdit()`** (`client/src/edit-merge.js`), never a bare `api.patch` of its form: it sends `_was`,
  what each detail held in the record the window was drawn from. `mergeEdit()` in `server/edit-merge.js` keeps a detail another login
  changed meanwhile and this window left alone, and refuses (`changed_meanwhile`, with both values and who saved) only a detail both
  changed — the window then asks whose value stays. A route that takes such edits names its fields there and applies only the keys
  present in the body; `_was` is never kept. A save without `_was` works as before. Guarded today: the patient record, staff, tariff
  lines and doctor fees, medicines, payers, store items, wards and beds, visiting doctors, lab test details and lab parameters (ranges
  compared as a list), referring doctors, the rights of a role (compared by what they give, star or not) and the Settings page — which
  sends only the settings changed on it, and never compares or answers a secret. `tools/edit-merge-test.mjs` keeps it.
- **An open screen follows the hospital mode.** `modeKey()` in `client/src/paper-mode.js` is what a screen was drawn with; `main.js`
  compares it on `settings.changed` and on every reconnect and draws the screen again — a screen with typed work or an open window is
  told instead, never redrawn. The server closes the doctor's desk in Paper itself: `doctorDeskOpenFor()` in `server/operating-mode.js`
  reads the mode exactly as `paperOnly()` does and refuses a new note or prescription (`doctor_desk_on_paper`); a consultation begun on
  the screen before the change may be finished.
- **A bill of another desk is named as that** (`bill_of_another_desk`, 403, nothing of the bill in the answer); "not found" is only for a
  bill that does not exist.
- **A count in the menu is what its screen lists for that login** — the Patient Messages badge reads the same scope as `GET /messages`
  and never counts a portal sign-in code.
- **A backup leaves the server by `npm run backup:pull`** (`tools/pull-backup.mjs`, run on the owner's computer): the newest finished
  backup is copied over SSH, verified file by file, the newest 14 are kept, and a note (`offsite-copy.json`) is left in the server's
  backup folder — `backupStatus().offsite`, the go-live list and Settings read it. Never a download of the database from a screen.
- **The scan reports that come ready** (register, waiting, by kind, within the promised time) are ordinary built reports written once
  at start-up (`ready_scan_reports_2026_12`): a hospital changes or removes them on the Report Builder screen and they do not come back.
- **A test builds its own hospital.** No test reads the database in `data/` or `DEMO-LOGINS.local.md`: `demoHospital()` in
  `tools/fixtures/demo-hospital.mjs` makes a disposable demonstration hospital in the temporary directory (the fixture of
  `tools/fixtures/hospital.mjs`, the demo masters, the department logins, every password the test one) and removes the folders of
  its own earlier runs. The flows outside the main suite (hospital mode, lab operations, outsourcing, payer change, insurance desks,
  every role's menu …) run as `npm run test:more` (`tools/more-tests.mjs`), the last step of `npm test`; a new test of that kind is
  added to its list. Each test has a port of its own; 4392 and 4393 are left to hand-testing copies. A test that passed leaves
  nothing in the temporary directory: it removes its folder once its server has gone, and the runner gives each test of the second
  set a temporary directory of its own (kept and named when the test failed).
- Times are local wall-clock everywhere: `localStamp()` in JS,
  `datetime('now','localtime')` in SQL. Never mix in a UTC timestamp.

## After editing
```bash
npm run build:css     # required whenever markup or classes change
npm start
```

## Ship everything in one command
```bash
npm run ship -- "what changed"            # styles, tests, git push, deploy to Oracle, verify every file
npm run ship -- "what changed" --no-test  # same, skipping the test suite
```
Oracle's data/ folder is never touched. Stops at the first failure.
