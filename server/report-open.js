/**
 * What a line of a report opens.
 *
 * Every line of every report leads somewhere, so a reviewer never has to hunt for what is behind a number:
 *  - a line that names a bill, a receipt, a patient, a stay, a visit or a voucher opens that record
 *    (`row._open`: { bill, receipt, patient, stay, visit, voucher, order })
 *  - a line that is a total of many — a department, a category, a payment mode, a doctor, a day, a medicine, a supplier,
 *    an account — opens the list that adds up to it (`row._open.list`: { id, query, title }); where a line has several
 *    figures, each figure opens its own list (`row._open.cells`: { column: { list } })
 *
 * What a line opens is decided here and nowhere else; the report sheet (client/src/report-sheet.js) only draws it.
 * A target the login may not open is left out. `tools/report-open-test.mjs` keeps list and figure together.
 */
import { all, today } from './db.js';
import { SEGMENTS, acct } from './accounting.js';
import * as M from './metrics.js';
import { resolveKinds, openRights, allowedBills } from './open-line.js';

const per = (q) => ({ preset: 'custom', from: q.from, to: q.to });
const day = (d) => ({ preset: 'custom', from: String(d).slice(0, 10), to: String(d).slice(0, 10) });
const ever = () => ({ preset: 'custom', from: '2000-01-01', to: today() });
const upTo = (d) => ({ preset: 'custom', from: '2000-01-01', to: d });
const lastYear = () => ({ preset: 'custom', from: M.addDays(today(), -365), to: today() });
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false));
const L = (id, query, title) => ({ id, query: clean(query), title: String(title || '').slice(0, 140) });
const isDay = (d) => /^\d{4}-\d{2}-\d{2}/.test(String(d || ''));
const fmt = (d) => String(d).slice(0, 10).split('-').reverse().join('-');
const has = (v) => v !== undefined && v !== null && v !== '';

/* the lists most totals open */
const revenue = (q, x, title) => L('list_revenue', { ...per(q), segment: q.segment, category: q.category, doctor_id: q.doctor_id, ...x }, title);
const bills = (q, x, title) => L('list_bills', { ...per(q), ...x }, title);
const money = (q, x, title) => L('list_money', { ...per(q), ...x }, title);
const pharmLines = (q, x, title) => L('list_pharmacy_lines', { ...per(q), ...x }, title);
const moves = (x, title) => L('list_stock_moves', { ...lastYear(), ...x }, `${title} — stock movements of the last 12 months`);
const ledger = (q, id, title, from = q.from) => (id ? L('ledger', { preset: 'custom', from, to: q.to, account_id: id }, `${title} — ledger`) : null);
const postings = (q, x, title) => L('list_journal', { ...per(q), ...x }, title);
const visits = (q, x, title, id = 'rec_op') => L(id, { ...per(q), ...x }, title);
const ofDoctor = (id) => (id ? { doctor_id: id } : { x_no_doctor: 1 });
const MODE_GROUP = { Cash: 'cash', UPI: 'upi', Card: 'card', Bank: 'bank', Other: 'other' };
const PAYER_KEY = { ar_insurance: 'insurance', ar_aarogyasri: 'aarogyasri', ar_corporate: 'corporate', ar_credit: 'credit', ar_trust: 'trust' };
/** Who owes a receivable: the ageing list for the accounts logins, the same bills or claims as a plain list for the others. */
const whoOwes = (q, key, title) => (['ar_patient', 'patient'].includes(key)
  ? [L('ar_ageing', { preset: 'custom', to: q.to, category: 'due' }, `${title} — who owes`), L('list_bills', { ...upTo(q.to), x_due: 1 }, `${title} — bills with a balance`)]
  : [L('ar_ageing', { preset: 'custom', to: q.to, category: PAYER_KEY[key] || key }, `${title} — who owes`), L('list_payer_open', { ...upTo(q.to), x_payer: PAYER_KEY[key] || key }, `${title} — claims not yet received`)]);
/** The hospital's reporting departments (metrics.REVENUE_DEPARTMENTS) as the journal segments they add up. */
const IP_SEGS = 'IP,ICU,ROOM,NURSING,PACKAGE';
const DEPT_SEGS = { OP: { x_segs: 'OP' }, ER: { x_segs: 'ER' }, IP: { x_segs: IP_SEGS }, PHARMACY: { x_segs: 'PHARMACY' }, LAB_OP: { x_segs: 'LAB', x_kind: 'NOTIP' }, LAB_IP: { x_segs: 'LAB', x_kind: 'IP' },
  OT: { x_segs: 'OT' }, IMAGING: { x_segs: 'IMAGING' }, OTHER: { x_segs: 'PROCEDURE,OTHER' } };
/** The columns of the doctors' revenue sheet (report-mgm.js doctorMatrix) as what the books filed there. */
const SHEET = { OP: { x_segs: 'OP' }, IP: { x_segs: IP_SEGS, x_payer_not: 'aarogyasri' }, AGS: { x_segs: IP_SEGS, x_payer: 'aarogyasri' }, LAB: { x_segs: 'LAB' }, XRAY: { x_segs: 'IMAGING' }, CT: { x_segs: 'IMAGING' },
  ECHO: { x_segs: 'IMAGING' }, IMG_OTHER: { x_segs: 'IMAGING' }, PHAR: { x_segs: 'PHARMACY' },
  OTHER: { x_segs: SEGMENTS.filter((s) => !['OP', 'LAB', 'IMAGING', 'PHARMACY', ...IP_SEGS.split(',')].includes(s)).join(',') } };
const SCANS = 'imaging (X-ray, CT, echo and other scans together)';
const SHEET_NAME = { OP: 'OP', IP: 'IP', AGS: 'Aarogyasri IP', LAB: 'lab', XRAY: SCANS, CT: SCANS, ECHO: SCANS, IMG_OTHER: SCANS, PHAR: 'pharmacy', OTHER: 'ER, OT and other' };
const PAYER_OF = { rec_insurance: 'insurance', rec_aarogyasri: 'aarogyasri', rec_corporate: 'corporate', rec_trust: 'trust', rec_credit: 'credit', pay_cash: 'self', pay_free: 'free', pay_insurance: 'insurance',
  pay_aarogyasri: 'aarogyasri', pay_corporate: 'corporate', pay_trust: 'trust', pay_credit: 'credit' };

/* families of reports that share a shape */
const bySegment = (key = 'segment') => (row, q) => (row[key] ? { list: revenue(q, { segment: undefined, x_segs: row[key] }, `${row.label} — revenue by bill`) } : null);
const byMedicineId = (key = 'id', name = 'name') => (row) => (row[key] ? { list: moves({ x_medicine_id: row[key] }, row[name]) } : null);
const byMedicineName = (key = 'name', extra = () => ({})) => (row) => (row[key] ? { list: moves({ x_medicine: row[key], ...extra(row) }, row[key]) } : null);
const batchOf = (r) => ({ x_batch: r.batch_no, x_store: r.location });
const pharmGroup = (param) => (row, q) => (has(row.k) ? { list: pharmLines(q, { [param]: row.k }, `${row.k} — medicine lines`) } : null);
const visitGroup = (param) => (row, q) => {
  if (!has(row.k)) return null;
  const base = { [param]: row.k }, t = `${row.k} — OP visits`;
  return { list: visits(q, base, t), cells: { new_visits: { list: visits(q, { ...base, x_visit_type: 'new' }, `${t}, new`) }, followups: { list: visits(q, { ...base, x_visit_type: 'followup' }, `${t}, follow-up`) },
    paid: { list: visits(q, { ...base, x_pay: 'paid' }, `${t}, paid`) }, free: { list: visits(q, { ...base, x_pay: 'free' }, `${t}, free`) } } };
};
const payerPatient = (id) => (row, q) => (row.uhid ? { list: bills(q, { x_uhid: row.uhid, x_cat: PAYER_OF[id], x_bill_type: PAYER_OF[id] === 'aarogyasri' ? 'IP' : undefined }, `${row.patient} — bills of the period`) } : null);
const expenseVoucher = (row) => (row.voucher_no ? { list: L('list_journal', { ...ever(), x_expense_no: row.voucher_no }, `Expense ${row.voucher_no} — postings`) } : null);
const staffDays = (row, q) => (row._staff_id ? { list: L('att_register', { ...per(q), x_staff_id: row._staff_id }, `${row.staff} — day by day`) } : null);
const grnLines = (no) => L('pharm_purchase', { ...ever(), x_grn_no: no }, `GRN ${no} — every line`);
const accountRow = (row, q) => ({ list: row._account_id ? ledger(q, row._account_id, row.name) : null });
const up = (g) => (g === 'upi' ? 'UPI' : g[0].toUpperCase() + g.slice(1));
/** A day of a desk's cash closing: the patient receipts and refunds that desk took that day. */
const dayMoney = (desk) => (row, q) => {
  if (!isDay(row.d)) return null;
  const d = { ...day(row.d), x_desk: desk, x_billed: 1 }, t = `${up(desk)} on ${fmt(row.d)}`;
  return { list: money(q, d, `${t} — receipts and refunds`), cells: { returns: { list: money(q, { ...d, x_refunds: 1 }, `${t} — refunds`) }, cash: { list: money(q, { ...d, x_modes: 'cash' }, `${t} — cash`) },
    upi: { list: money(q, { ...d, x_modes: 'upi' }, `${t} — UPI`) }, card: { list: money(q, { ...d, x_modes: 'debit_card,credit_card' }, `${t} — card`) },
    online: { list: money(q, { ...d, x_modes: 'bank_transfer,cheque' }, `${t} — bank transfer and cheque`) } } };
};
const monthEnd = (ym, cap) => { const [y, m] = ym.split('-').map(Number), last = `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`; return last > cap ? cap : last; };

const DRILL = {
  /* management */
  revenue_department: bySegment(),
  revenue_category: (row, q) => ({ list: revenue(q, { category: undefined, x_cat: row.category }, `${row.label} — revenue by bill`) }),
  collections_mode: (row, q) => ({ list: money(q, { mode: row.mode, category: q.category, doctor_id: q.doctor_id, segment: q.segment }, `${row.label} — receipts`) }),
  doctor_revenue: (row, q) => ({ list: revenue(q, { doctor_id: undefined, ...ofDoctor(row._doctor_id), x_bills_only: 1 }, `${row.doctor} — revenue by bill`) }),
  daily_trend: (row, q) => { const d = day(row.d), t = fmt(row.d); return { list: revenue(q, d, `Revenue on ${t}`), cells: {
    collected: { list: money(q, { ...d, category: q.category, segment: q.segment }, `Collected on ${t}`) }, expense: { list: postings(q, { ...d, x_type: 'expense' }, `Expenses on ${t}`) } } }; },
  expense_category: (row, q) => (row._account_id ? { list: postings(q, { account_id: row._account_id, segment: q.segment, x_type: 'expense' }, `${row.name} — postings`) } : null),
  receivables_summary: (row, q) => ({ list: whoOwes(q, row.key, row.label), cells: { balance: { list: ledger(q, acct(row.key)?.id, row.label, M.fyStart(q.to)) } } }),
  op_ip_stats: (row, q) => { const d = day(row.d), t = fmt(row.d), x = { x_doctor_id: q.doctor_id }; return { list: visits(q, { ...d, ...x }, `Visits on ${t}`, 'rec_registrations'), cells: {
    op: { list: visits(q, { ...d, ...x }, `OP visits on ${t}`) }, op_new: { list: visits(q, { ...d, ...x, x_visit_type: 'new' }, `New OP visits on ${t}`) }, op_followup: { list: visits(q, { ...d, ...x, x_visit_type: 'followup' }, `Follow-up visits on ${t}`) },
    er: { list: visits(q, { ...d, ...x, visit_kind: 'EMG' }, `Emergency visits on ${t}`, 'rec_registrations') }, admissions: { list: L('rec_admissions', { ...d, x_any: 1 }, `Admissions on ${t}`) }, discharges: { list: L('rec_discharges', d, `Discharges on ${t}`) } } }; },
  patient_category: (row, q) => ({ list: bills(q, { x_cat: row.category }, `${row.label} — bills`) }),

  /* finance */
  trial_balance: (row, q) => ({ list: ledger(q, row.id, row.name) }),
  profit_loss: accountRow,
  balance_sheet: (row, q) => ({ list: row._account_id ? ledger(q, row._account_id, row.name, M.fyStart(q.to))
    : /^Profit to date/.test(row.name || '') ? L('profit_loss', { preset: 'custom', from: M.fyStart(q.to), to: q.to }, 'Profit and loss of the year so far') : null }),
  gst_summary: accountRow,
  cash_flow: (row, q) => (has(row.name) && !row.bold ? { list: postings(q, { x_flow: row.name }, `${row.name} — cash and bank postings`) } : null),
  mode_reconciliation: (row, q) => ({ list: money(q, { x_modes: { cash: 'cash', upi: 'upi', card: 'card,debit_card,credit_card', bank_transfer: 'bank_transfer', cheque: 'cheque' }[row.mode], x_source: 'payers' }, `${row.label} — receipts`) }),
  fin_expense: expenseVoucher, expense_daybook: expenseVoucher, fuel_register: expenseVoucher,
  expense_head_summary: (row, q) => (has(row.head) ? { list: L('expense_daybook', { ...per(q), x_head: row.head }, `${row.head} — every expense`) } : null),
  cuts_register: (row) => (!isDay(row.d) ? null : row.kind === 'Refund to patient' ? { list: L('fin_refunds', day(row.d), `Refunds on ${fmt(row.d)}`) }
    : row.kind === 'Doctor cut / payout' ? { list: L('visiting_doctor_payments', day(row.d), `Doctor payouts on ${fmt(row.d)}`) } : { list: L('expense_daybook', day(row.d), `Expenses on ${fmt(row.d)}`) }),
  cash_closing_reception: dayMoney('reception'), cash_closing_pharmacy: dayMoney('pharmacy'),
  cash_handover_register: (row, q) => (isDay(row.d) && ['reception', 'pharmacy'].includes(row.desk) ? { list: money(q, { ...day(row.d), x_desk: row.desk, x_billed: 1 }, `${up(row.desk)} — receipts and refunds on ${fmt(row.d)}`) } : null),
  doctor_collection_reconciliation: (row, q) => ({ list: bills(q, ofDoctor(row._doctor_id), `${row.doctor} — bills`) }),
  doctor_department_matrix: (row, q) => { const base = { x_doctor: row.doctor, segment: undefined, category: undefined, doctor_id: undefined };
    return { list: revenue(q, base, `${row.doctor} — revenue by bill`), cells: Object.fromEntries(Object.keys(SHEET).filter((k) => +row[k]).map((k) => [k, { list: revenue(q, { ...base, ...SHEET[k] }, `${row.doctor} — ${SHEET_NAME[k]} revenue`) }])) }; },
  referral_analytics: (row, q) => (row.id ? { list: L('referral_statement', { ...per(q), x_referral_id: row.id }, `${row.name} — patients referred`) } : null),
  visiting_doctor_share: (row) => (row._visiting_id ? { list: L('visiting_doctor_work', { ...ever(), visiting_doctor_id: row._visiting_id }, `${row.name} — fee register`) } : null),
  visiting_doctor_payments: (row) => (row.doctor_id ? { list: L('visiting_doctor_work', { ...ever(), visiting_doctor_id: row.doctor_id }, `${row.doctor} — fee register`) } : null),

  /* pharmacy */
  pharm_daily: (row, q) => { const d = day(row.d), t = fmt(row.d); return { list: pharmLines(q, d, `Medicine lines of ${t}`), cells: { op: { list: pharmLines(q, { ...d, x_bill_type: 'PHARM', x_refund: '0' }, `OP sales of ${t}`) },
    ip: { list: pharmLines(q, { ...d, x_bill_type: 'IP', x_refund: '0' }, `IP issues of ${t}`) }, returns: { list: pharmLines(q, { ...d, x_refund: '1' }, `Returns of ${t}`) } } }; },
  pharm_medicine_sales: pharmGroup('x_medicine'), pharm_generic_sales: pharmGroup('x_generic'), pharm_brand_sales: pharmGroup('x_brand'), pharm_dept_sales: pharmGroup('x_department'), pharm_patient: pharmGroup('x_patient'),
  pharm_ip_consumption: (row, q) => (row.uhid ? { list: pharmLines(q, { x_uhid: row.uhid, x_bill_type: 'IP', x_refund: '0' }, `${row.patient} — medicines issued`) } : null),
  pharm_doctor_rx: (row, q) => ({ list: L('list_prescriptions', { ...per(q), ...ofDoctor(row._doctor_id) }, `${row.doctor} — prescriptions`) }),
  pharm_payment_mode: (row, q) => (row.kind === 'Money received' ? { list: money(q, { x_desk: 'pharmacy', x_billed: 1, x_mode_group: MODE_GROUP[row.mode] }, `${row.mode} — pharmacy receipts`) }
    : row.kind === 'Still owed' ? { list: L('pharm_due', per(q), 'Pharmacy dues') } : row.mode === 'Aarogyasri' ? { list: L('pharm_aarogyasri', per(q), 'Aarogyasri pharmacy') }
    : ['Insurance', 'Corporate'].includes(row.mode) ? { list: L('pharm_insurance', per(q), 'Insurance pharmacy') } : null),
  pharm_stock: byMedicineId(), pharm_low_stock: byMedicineId(), pharm_out_of_stock: byMedicineId(), pharm_slow: byMedicineId(), pharm_dead: byMedicineId(),
  pharmacy_stock_batches: (row) => (row.medicine_id ? { list: moves({ x_medicine_id: row.medicine_id, ...batchOf(row) }, row.name) } : null),
  pharm_location_stock: byMedicineName('name', (r) => ({ x_store: r.location })), pharm_batch_stock: byMedicineName('name', batchOf), pharm_expiry: byMedicineName('name', batchOf),
  emergency_store_batches: byMedicineName('name', batchOf), pharmacy_product_master: byMedicineName(),
  pharmacy_stock_losses: byMedicineName('name', batchOf), pharmacy_expiry_removals: byMedicineName('name', batchOf), emergency_store_usage: byMedicineName('name', batchOf), emergency_store_transfers: byMedicineName(),
  pharm_adjustments: byMedicineName('item', batchOf), pharm_purchase_return: byMedicineName('item'), pharm_purchase: byMedicineName('item'), grn_line_costing: byMedicineId('_medicine_id', 'item'), ward_indent_audit: byMedicineName(),
  pharm_fast: (row, q) => (row._medicine_id ? { list: pharmLines(q, { x_medicine_id: row._medicine_id, x_refund: '0' }, `${row.name} — medicine lines`) } : null),
  pharm_margin: (row, q) => (has(row.item) ? { list: pharmLines(q, { x_medicine: row.item }, `${row.item} — medicine lines`) } : null),
  pharm_supplier_purchase: (row, q) => (has(row.supplier) ? { list: L('pharm_grn', { ...per(q), x_supplier: row.supplier }, `${row.supplier} — GRNs`) } : null),
  pharm_supplier_outstanding: (row) => (has(row.supplier) ? { list: L('pharm_grn', { ...ever(), x_supplier: row.supplier, x_open: 1 }, `${row.supplier} — GRNs not paid in full`) } : null),
  pharm_valuation: (row) => (has(row.location) ? { list: L('pharm_batch_stock', { x_store: row.location }, `${row.location} — batches in stock`) } : null),
  pharm_transfers: (row) => (row._transfer_id ? { page: `/stock-transfers?id=${row._transfer_id}` } : null),
  pharmacy_company_summary: (row) => (has(row.manufacturer) && row.manufacturer !== '—' ? { list: L('pharmacy_product_master', { manufacturer: row.manufacturer }, `${row.manufacturer} — products`) } : null),

  /* reception */
  rec_doctor_op: visitGroup('x_doctor'), rec_dept_op: visitGroup('x_department'), rec_category: visitGroup('x_category'), ops_dept_patients: visitGroup('x_department'),
  rec_discharge_category_list: (row, q) => ({ list: bills(q, { x_department: row.label, x_cat: row.category }, `${row.label} · ${row.category} — bills`) }),
  rec_discharge_category_summary: (row, q) => ({ list: bills(q, { x_care: row.label, x_cat: row.category }, `${row.label} · ${row.category} — bills`) }),
  rec_payment_mode: (row, q) => ({ list: money(q, { x_desk: 'reception', x_billed: 1, x_source: 'payers', x_mode_group: MODE_GROUP[row.mode] }, `${row.mode} — reception receipts`) }),
  ...Object.fromEntries(Object.keys(PAYER_OF).map((id) => [id, payerPatient(id)])),
  category_wise: (row, q) => (q.report_type && q.report_type !== 'summary' ? null
    : { list: L('category_wise', { ...per(q), report_type: 'detailed', svc_category: row.name, encounter_type: q.encounter_type, user_id: q.user_id, doctor_id: q.doctor_id, referral_id: q.referral_id }, `${row.name} — every line: bill, patient, doctor, referred by, billed by`) }),
  doctor_wise: (row, q, out) => { if (!out.category_keys) return null;
    const base = { ...per(q), report_type: 'detailed', ...ofDoctor(row._doctor_id), svc_category: q.svc_category, encounter_type: q.encounter_type, user_id: q.user_id, referral_id: q.referral_id };
    return { list: L('doctor_wise', base, `${row.doctor} — every charge`), cells: Object.fromEntries(Object.entries(out.category_keys).filter(([k]) => +row[k]).map(([k, c]) => [k, { list: L('doctor_wise', { ...base, svc_category: c }, `${row.doctor} — ${c}`) }])) }; },

  /* executive */
  exe_daily_summary: (row, q) => { const d = day(row.d), t = fmt(row.d); return { list: bills(q, d, `Bills of ${t}`), cells: { revenue: { list: L('list_revenue', d, `Revenue on ${t}`) },
    collected: { list: L('list_money', { ...d, x_billed: 1, x_source: 'payers' }, `Money received on ${t}`) }, refunds: { list: L('list_money', { ...d, x_billed: 1, x_refunds: 1 }, `Refunds on ${t}`) },
    expense: { list: L('list_journal', { ...d, x_type: 'expense' }, `Expenses on ${t}`) }, due: { list: bills(q, { ...d, x_due: 1 }, `Bills of ${t} with a balance`) }, op: { list: visits(q, d, `OP visits on ${t}`) },
    admissions: { list: L('rec_admissions', d, `Admissions on ${t}`) } } }; },
  exe_revenue: bySegment(), fin_revenue: bySegment(), exe_departments: bySegment(),
  revenue_today_departments: (row, q) => (DEPT_SEGS[row.key] ? { list: L('list_revenue', { ...per(q), ...DEPT_SEGS[row.key] }, `${row.label} — revenue by bill`) } : null),
  exe_collection: (row, q) => { const d = { ...day(row.d), x_billed: 1, x_source: 'payers' }, t = fmt(row.d);
    return { list: L('list_money', d, `Money received on ${t}`), cells: { ...Object.fromEntries(M.MODE_GROUPS.map((g) => [g, { list: L('list_money', { ...d, x_mode_group: g }, `${up(g)} on ${t}`) }])),
      refunded: { list: L('list_money', { ...d, x_refunds: 1 }, `Refunds on ${t}`) } } }; },
  exe_expense: (row, q) => ({ list: postings(q, { x_type: 'expense', x_group: row.label }, `${row.label} — postings`) }),
  exe_outstanding: (row, q) => ({ list: whoOwes(q, row.key, row.label) }), fin_receivables: (row, q) => ({ list: whoOwes(q, row.key, row.label) }),
  exe_monthly: (row, q) => (/^\d{4}-\d{2}$/.test(row.month) ? { list: L('exe_daily_summary', { preset: 'custom', from: `${row.month}-01` < q.from ? q.from : `${row.month}-01`, to: monthEnd(row.month, q.to) }, `${row.month} — day by day`) } : null),
  exe_mis: (row, q) => { const m = String(row.metric || ''), to = (id, t) => ({ list: L(id, per(q), t) });
    return m.startsWith('Revenue') ? to('exe_revenue', 'Revenue by department') : m.startsWith('Collections') ? to('exe_collection', 'Collections day by day') : m.startsWith('Expenses') ? to('exe_expense', 'Expenses by category')
      : m.startsWith('Operating result') ? to('exe_daily_summary', 'Revenue and expense day by day') : m.startsWith('Cash surplus') ? { list: [L('cash_flow', per(q), 'Cash flow statement'), L('exe_collection', per(q), 'Collections day by day')] }
      : m.startsWith('Refunds') ? to('fin_refunds', 'Refunds') : m.startsWith('Receivables') ? to('exe_outstanding', 'Outstanding by type') : m.startsWith('Patient advances') ? to('fin_advances', 'Advances held') : null; },

  /* operational, staff */
  ops_occupancy: (row) => (has(row.ward) && +row.occupied ? { list: L('ip_patient_list', { x_ward: row.ward }, `${row.ward} — who is in`) } : null),
  ops_los: (row, q) => (has(row.ward) ? { list: L('rec_discharges', { ...per(q), x_ward: row.ward }, `${row.ward} — discharges`) } : null),
  ops_doctor_activity: (row, q) => (row._doctor_id ? { list: visits(q, { x_doctor_id: row._doctor_id }, `${row.doctor} — OP visits`), cells: { admissions: { list: L('rec_admissions', { ...per(q), x_doctor_id: row._doctor_id }, `${row.doctor} — admissions`) },
    prescriptions: { list: L('list_prescriptions', { ...per(q), doctor_id: row._doctor_id }, `${row.doctor} — prescriptions`) } } } : null),
  att_summary: staffDays, att_register: staffDays, att_exceptions: staffDays,
  att_department: (row, q) => (has(row.department) ? { list: L('att_summary', { ...per(q), x_department: row.department }, `${row.department} — staff`) } : null),
};

/** Columns whose value is a code naming a record. */
const CODE_KEYS = { bill_no: 'bill', receipt_no: 'receipt', uhid: 'patient', ip_no: 'stay', encounter_no: 'visit', voucher_no: 'voucher', grn_no: 'grn', order_no: 'order' };

/**
 * Mark every line of a report result with what it opens. `allowedReport(id)` says whether this login may open a list.
 * Returns the result (rows get `_open`; `opens` is set when at least one line opens something).
 */
export function attachOpens(def, q, out, user, allowedReport) {
  const rights = openRights(user), drill = DRILL[def.id] || def.drill || null;   // a built report says itself what a line of its summary opens
  const tables = [out, ...(out.blocks || [])].filter((t) => Array.isArray(t.rows) && t.rows.length);
  // statements name accounts by their name or code: find the account once
  if (['profit_loss', 'balance_sheet'].includes(def.id) && rights.voucher && Array.isArray(out.rows)) {
    const byName = new Map(), byCode = new Map();
    for (const a of all('SELECT id, code, name FROM accounts')) { byName.set(a.name, a.id); byCode.set(a.code, a.id); }
    for (const row of out.rows) if (!row.bold) row._account_id = (row.code && byCode.get(row.code)) || byName.get(row.name) || undefined;
  }
  // a list is offered only when this login may open it; where a line names several, the first it may open
  const pick = (l) => [].concat(l || []).find((c) => c && allowedReport(c.id));
  const sameGrn = def.id === 'pharm_purchase' && q.x?.grn_no;
  // a figure of nothing has nothing behind it: no list for a zero, none for a line whose figures are all zero
  const figures = (out.columns || []).filter((c) => ['money', 'number'].includes(c.type) && !['sno', 'sl'].includes(c.key)).map((c) => c.key);
  const isFigure = new Set(figures);
  let any = false;
  for (const t of tables) {
    const keys = Object.keys(CODE_KEYS).filter((k) => t.rows.some((r) => typeof r[k] === 'string' && r[k]));
    const byKind = {};
    for (const k of keys) (byKind[CODE_KEYS[k]] ??= []).push(...t.rows.map((r) => r[k]).filter((v) => typeof v === 'string' && v));
    const found = keys.length ? resolveKinds(user, byKind, rights) : {};
    const okBills = allowedBills(rights, t.rows.map((r) => r._bill_id).filter(Boolean));
    for (const row of t.rows) {
      const o = {};
      for (const k of keys) { const hit = found[CODE_KEYS[k]]?.[row[k]]; if (hit) for (const [kk, v] of Object.entries(hit)) if (o[kk] === undefined) o[kk] = v; }
      // ids the report carries itself say exactly which record the line is
      if (row._bill_id && okBills.has(+row._bill_id)) o.bill = +row._bill_id;
      if (row._patient_id && rights.patient) o.patient = +row._patient_id;
      if (row._receipt_id && rights.receipt) o.receipt = +row._receipt_id;
      if (row._voucher_id && rights.voucher) o.voucher = +row._voucher_id;
      if (o.grn) { if (!sameGrn && allowedReport('pharm_purchase')) o.cells = { grn_no: { list: grnLines(o.grn_no) } }; delete o.grn; delete o.grn_no; }
      if (drill && t === out && row._head === undefined) {
        let d = null;
        try { d = drill(row, q, out); } catch { d = null; }   // a line of an unexpected shape simply opens nothing
        // (the history of a medicine or of an account is worth opening even when today's figure is nothing)
        const blank = figures.length > 0 && figures.every((k) => !+row[k]);
        let list = pick(d?.list);
        if (blank && list && !['list_stock_moves', 'ledger'].includes(list.id)) list = null;
        if (list) o.list = list;
        if (d?.page) o.page = d.page;
        for (const [k, c] of Object.entries(d?.cells || {})) { if (isFigure.has(k) && !+row[k]) continue; const cl = pick(c?.list); if (cl) (o.cells ??= {})[k] = { list: cl }; }
      }
      // a line that is only a list of GRN lines opens that list
      if (!o.list && o.cells?.grn_no && Object.keys(o).length === 1) o.list = o.cells.grn_no.list;
      if (Object.keys(o).length) { row._open = o; any = true; }
    }
  }
  if (any) out.opens = true;
  return out;
}

/** The reports whose lines open a list (for the tests). */
export const drillReports = () => Object.keys(DRILL);
