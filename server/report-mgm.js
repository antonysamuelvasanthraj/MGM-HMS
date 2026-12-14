/**
 * Month-closing reports in the shape the hospital keeps them on paper and in Excel:
 * doctor-wise revenue, daily cash closing (reception and pharmacy), cash handed over,
 * expenses by day and by head, cuts and payouts, fuel, ambulance, dues, the in-patient
 * list and the referral statement. Figures come from the ledger and transaction tables.
 */
import { all, one, today } from './db.js';
import {receiptDeskSql} from './receipt-desk.js';
import {collectionPolicy} from './collection-policy.js';
import { tagReceiptRows } from './payments.js';
import { LINE_DOCTOR, POSTING_DOCTOR } from './line-doctor.js';

const r2 = (v) => Math.round((+v || 0) * 100) / 100;
const col = (key, label, type = 'text') => ({ key, label, type });
const money = (k, l) => col(k, l, 'money');
const num = (k, l) => col(k, l, 'number');
const date = (k, l) => col(k, l, 'date');
const kpi = (label, value, type = 'money') => ({ label, value, type });
const sum = (rows, k) => r2(rows.reduce((s, r) => s + (+r[k] || 0), 0));
const F = 'finance.view', R = 'reports.reception', P = 'reports.pharmacy';
const range = (q) => ({ from: q.from || today(), to: q.to || today() });
/** A handover stores what was expected and declared per mode as JSON; older rows may hold a plain number. */
const modes = (v) => { try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : { cash: +o || 0 }; } catch { return { cash: +v || 0 }; } };
const allModes = (v) => r2(Object.values(modes(v)).reduce((s, x) => s + (+x || 0), 0));
const LIVE_EXPENSE = "coalesce(x.status,'') NOT IN ('cancelled','rejected','void')";

/** X-ray, CT and 2D echo are told apart by the test's name; anything else stays under other imaging. */
export function imagingGroup(name) {
  const n = String(name || '');
  if (/x-?\s?ray|radiograph/i.test(n)) return 'XRAY';
  if (/\bCT\b|computed tomography/i.test(n)) return 'CT';
  if (/echo/i.test(n)) return 'ECHO';
  return 'IMG_OTHER';
}

/** The old system's category master: what a line on a bill is called in the category-wise report. */
export const SERVICE_CATEGORIES = ['Consultation', 'Investigation', 'X RAY', 'CT SCAN', '2D ECHO', 'Other imaging', 'Procedure Charges', 'ER Charges', 'Package', 'Bed & ward charges', 'Pharmacy', 'Ambulance', 'Charges'];
export function serviceCategory(item) {
  const n = String(item.description || ''), c = String(item.category || '');
  if (/ambulance/i.test(n)) return 'Ambulance';
  if (c === 'pharmacy' || item.batch_id) return 'Pharmacy';
  if (c === 'consultation') return 'Consultation';
  if (c === 'imaging') return { XRAY: 'X RAY', CT: 'CT SCAN', ECHO: '2D ECHO' }[imagingGroup(n)] || 'Other imaging';
  if (c === 'lab') return 'Investigation';
  if (c === 'package') return 'Package';
  if (c === 'emergency') return 'ER Charges';
  if (['procedure', 'ot', 'surgery', 'anaesthesia', 'professional'].includes(c)) return 'Procedure Charges';
  if (['bed', 'room', 'nursing', 'ipd', 'icu'].includes(c)) return 'Bed & ward charges';
  return 'Charges';
}
/** OP or IP follows the bill's visit, never the service name. */
const VISIT_SQL = "CASE WHEN b.bill_type='IP' OR e.kind='IP' THEN 'IP' ELSE 'OP' END";
const dmy = (d) => String(d || '').split('-').reverse().join('-');

/**
 * Every charge line on the bills of a period, with what a reviewer asks of it: whose bill it is, OP or IP, under which doctor,
 * who referred the patient, who billed it, and the category the old register files it under. The category-wise and the
 * doctor-wise reports both read it here, so a line is the same line in each. `pharmacy` adds the pharmacy counter bills.
 */
export function chargeLines(q, { pharmacy = false } = {}) {
  const { from, to } = range(q), w = ["b.status<>'cancelled'", 'b.bill_date BETWEEN ? AND ?', 'i.amount<>0'], args = [from, to];
  if (!pharmacy) w.push("b.bill_type<>'PHARM'");
  if (q.encounter_type) { w.push(`${VISIT_SQL}=?`); args.push(q.encounter_type); }
  if (q.user_id) { w.push('coalesce(i.created_by, b.created_by)=?'); args.push(q.user_id); }
  if (q.x?.no_doctor) w.push(`${LINE_DOCTOR()} IS NULL`);
  else if (q.doctor_id) { w.push(`${LINE_DOCTOR()}=?`); args.push(q.doctor_id); }
  if (q.referral_id) { w.push('(pt.referral_doctor_id=? OR pt.referral_hospital_id=?)'); args.push(q.referral_id, q.referral_id); }
  return all(`SELECT b.id bid, b.bill_no, b.created_at at, ${VISIT_SQL} visit, pt.id patient_id, pt.uhid, pt.name patient,
      ${LINE_DOCTOR()} doctor_id, coalesce(d.name,'Direct / unassigned') doctor, coalesce(rd.name, rh.name, '') referred_by, coalesce(u.name,'') billed_by,
      i.category icat, i.description, i.qty, i.amount, i.batch_id, i.discount line_disc, b.discount bill_disc
    FROM bill_items i JOIN bills b ON b.id=i.bill_id JOIN patients pt ON pt.id=b.patient_id
    LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN users d ON d.id=${LINE_DOCTOR()}
    LEFT JOIN users u ON u.id=coalesce(i.created_by, b.created_by)
    LEFT JOIN referral_sources rd ON rd.id=pt.referral_doctor_id LEFT JOIN referral_sources rh ON rh.id=pt.referral_hospital_id
    WHERE ${w.join(' AND ')} ORDER BY b.created_at, b.id, i.id`, ...args)
    .map((r) => ({ at: r.at, uhid: r.uhid, patient: r.patient, visit: r.visit, bill_no: r.bill_no, bid: r.bid, category: serviceCategory({ category: r.icat, description: r.description, batch_id: r.batch_id }),
      service: r.description, qty: +r.qty || 0, doctor: r.doctor, referred_by: r.referred_by, billed_by: r.billed_by, disc: +r.line_disc > 0 || +r.bill_disc > 0 ? 'YES' : 'No', amount: r2(r.amount),
      _patient_id: r.patient_id, _bill_id: r.bid, _doctor_id: r.doctor_id || 0 }))
    .filter((r) => !q.svc_category || r.category === q.svc_category);
}

const MATRIX = [['OP', 'OP'], ['IP', 'IP'], ['AGS', 'AGS (Aarogyasri IP)'], ['LAB', 'LAB'], ['XRAY', 'X-RAY'], ['CT', 'CT'], ['ECHO', '2D ECHO'],
  ['IMG_OTHER', 'Other imaging'], ['PHAR', 'PHAR'], ['OTHER', 'ER / OT / other']];
const IP_SEGMENTS = ['IP', 'ICU', 'ROOM', 'NURSING', 'PACKAGE'];

/** Net income per treating doctor and department; imaging is shared out by the tests on each bill. */
export function doctorMatrix({ from, to }) {
  const lines = all(`SELECT coalesce(u.name,'Direct / unassigned') doctor, coalesce(l.segment,'OTHER') seg, b.id bill_id, b.payer_type, l.doctor_id line_doctor,
      sum(CASE WHEN a.subtype='revenue' THEN l.credit-l.debit ELSE 0 END)
        - sum(CASE WHEN a.system_key IN ('discount_allowed','free_treatment','sales_returns','package_adjustment') THEN l.debit-l.credit ELSE 0 END) net
    FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN accounts a ON a.id=l.account_id
      LEFT JOIN bills b ON v.source='bill' AND b.id=v.source_id LEFT JOIN encounters e ON e.id=b.encounter_id
      LEFT JOIN users u ON u.id=coalesce(l.doctor_id,b.doctor_id,e.doctor_id)
    WHERE a.type='income' AND v.voucher_date BETWEEN ? AND ? GROUP BY doctor, seg, b.id, l.doctor_id`, from, to);
  const byDoctor = new Map();
  const add = (doctor, key, v) => {
    if (!byDoctor.has(doctor)) byDoctor.set(doctor, { doctor, total: 0, ...Object.fromEntries(MATRIX.map(([k]) => [k, 0])) });
    const row = byDoctor.get(doctor); row[key] += v; row.total += v;
  };
  for (const l of lines) {
    const net = l.net || 0;
    if (!net) continue;
    if (l.seg === 'IMAGING') {
      const items = l.bill_id ? all(`SELECT coalesce(s.name, bi.description) name, bi.amount FROM bill_items bi LEFT JOIN services s ON s.id=bi.service_id
        WHERE bi.bill_id=? AND bi.revenue_head='IMAGING' AND bi.amount>0 AND bi.doctor_id IS ?`, l.bill_id, l.line_doctor ?? null) : [];
      const whole = items.reduce((s, i) => s + i.amount, 0);
      if (!whole) { add(l.doctor, 'IMG_OTHER', net); continue; }
      for (const i of items) add(l.doctor, imagingGroup(i.name), net * i.amount / whole);
    } else if (IP_SEGMENTS.includes(l.seg)) add(l.doctor, l.payer_type === 'aarogyasri' ? 'AGS' : 'IP', net);
    else add(l.doctor, { OP: 'OP', LAB: 'LAB', PHARMACY: 'PHAR' }[l.seg] || 'OTHER', net);
  }
  const rows = [...byDoctor.values()].map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? r2(v) : v])))
    .sort((a, b) => b.total - a.total);
  return rows;
}

/** One line per day for a desk: what was collected by mode, cash paid out, and cash handed over. */
function cashClosing(desk) {
  return (q) => {
    const { from, to } = range(q), pharm = desk === 'pharmacy';
    const receiptSide = `${receiptDeskSql()}='${desk}'`;
    // Positive receipts are gross collections; negative payment rows are refunds, counted once.
    const pay = all(`SELECT p.pay_date d,
        sum(CASE WHEN p.amount>0 AND b.bill_type='IP' THEN p.amount ELSE 0 END) ip,
        sum(CASE WHEN p.amount>0 AND b.bill_type<>'IP' THEN p.amount ELSE 0 END) op,
        sum(CASE WHEN p.amount>0 THEN p.amount ELSE 0 END) total,
        sum(CASE WHEN p.amount>0 AND p.mode='upi' THEN p.amount ELSE 0 END) upi,
        sum(CASE WHEN p.amount>0 AND p.mode IN ('debit_card','credit_card') THEN p.amount ELSE 0 END) card,
        sum(CASE WHEN p.amount>0 AND p.mode IN ('bank_transfer','cheque') THEN p.amount ELSE 0 END) online,
        sum(CASE WHEN p.amount>0 AND p.mode='cash' THEN p.amount ELSE 0 END) cash,
        sum(CASE WHEN p.amount<0 THEN -p.amount ELSE 0 END) returns,
        sum(CASE WHEN p.amount<0 AND p.mode='cash' THEN -p.amount ELSE 0 END) refund_cash
      FROM payments p JOIN bills b ON b.id=p.bill_id
      WHERE p.cancelled=0 AND ${receiptSide} AND p.pay_date<=? GROUP BY p.pay_date`, to);
    // Cash leaves on the payment voucher date, which may differ from the expense date.
    const spent = pharm ? [] : all(`SELECT v.voucher_date d, sum(l.credit-l.debit) v
      FROM journal_vouchers v JOIN journal_lines l ON l.voucher_id=v.id JOIN accounts a ON a.id=l.account_id
      WHERE v.source='expense_payment' AND a.system_key='cash' AND v.voucher_date<=? GROUP BY v.voucher_date`, to);
    const handed = all(`SELECT handover_date d, declared FROM cash_handovers
      WHERE desk=? AND status IN ('submitted','accepted') AND handover_date<=?`, desk, to)
      .map(h=>({d:h.d,v:+modes(h.declared).cash||0}));
    const days = new Map();
    const day = d=>days.get(d)||days.set(d,{d,op:0,ip:0,total:0,upi:0,card:0,online:0,cash:0,returns:0,refund_cash:0,expense:0,handed:0}).get(d);
    for(const p of pay)Object.assign(day(p.d),p);
    for(const e of spent)day(e.d).expense=e.v;
    for(const h of handed)day(h.d).handed+=h.v;
    let inHand=0,opening=0;
    const rows=[];
    for(const r of [...days.values()].sort((a,b)=>a.d.localeCompare(b.d))){
      const net=r2(r.cash-r.refund_cash-r.expense);
      inHand=r2(inHand+net-r.handed);
      if(r.d<from){opening=inHand;continue;}
      rows.push({...r,net_cash:net,in_hand:inHand});
    }
    const moneyCols = (cols) => cols.filter((c) => c.type === 'money' && c.key !== 'in_hand').map((c) => c.key);
    const columns = pharm
      ? [date('d', 'Date'), money('total', 'Total'), money('upi', 'UPI (PhonePe)'), money('card', 'Card'), money('returns', 'Sale return'), money('online', 'Online'), money('cash', 'Cash'), money('net_cash', 'Net cash'), money('handed', 'Handed over'), money('in_hand', 'Cash at desk (running)')]
      : [date('d', 'Date'), money('op', 'OP'), money('ip', 'IP'), money('total', 'Total'), money('upi', 'UPI (PhonePe)'), money('card', 'Card'), money('online', 'Online'), money('cash', 'Cash'), money('expense', 'Expenses (cash)'), money('returns', 'Refunds'), money('net_cash', 'Net cash'), money('handed', 'Handed over'), money('in_hand', 'Cash at desk (running)')];
    return { subtitle: 'Net cash = cash received − cash refunds − cash expenses paid. Handed over = cash in the handovers this desk submitted to the administrator. Cash at desk includes earlier cash carried forward; expenses use their payment date.',
      kpis: [kpi('Opening cash', opening), kpi('Collected', sum(rows, 'total')), kpi('Cash', sum(rows, 'cash')), kpi('Net cash', sum(rows, 'net_cash')), kpi('Handed over', sum(rows, 'handed')), kpi('Cash at desk at period end', inHand)],
      columns, rows, total: moneyCols(columns) };
  };
}

const MODE_NAME = { cash: 'Cash', upi: 'UPI', debit_card: 'Debit card', credit_card: 'Credit card', card: 'Card', bank_transfer: 'Bank transfer', cheque: 'Cheque', netbanking: 'Net banking', wallet: 'Wallet' };
const PAYER_NAME = { self: 'Self', insurance: 'Insurance', aarogyasri: 'Aarogyasri', scheme: 'Aarogyasri', corporate: 'Corporate', trust: 'Trust', credit: 'Credit', free: 'Free', due: 'Self' };
const RECEIPT_KIND = { advance: 'Advance', payment: 'Payment', refund: 'Refund' };

/** Bills that still carry a balance (reception bills; the pharmacy has its own due report), one line a bill. */
function openDues(where, args, extra) {
  const bills = all(`SELECT b.*, pt.uhid, pt.name patient, coalesce(pt.mobile,'') mobile, ${VISIT_SQL} visit,
      (SELECT a.ip_no FROM admissions a WHERE a.encounter_id=b.encounter_id ORDER BY a.id DESC LIMIT 1) ip_no,
      (SELECT group_concat(s.reason,'; ') FROM bill_settlements s WHERE s.bill_id=b.id AND s.mode IN ('due','credit') AND s.status<>'cancelled' AND s.reason IS NOT NULL AND s.reason<>'') due_reason
    FROM bills b JOIN patients pt ON pt.id=b.patient_id LEFT JOIN encounters e ON e.id=b.encounter_id
    WHERE b.status<>'cancelled' AND b.bill_type<>'PHARM' AND b.balance>0.005 AND ${where} ORDER BY b.bill_date, b.id`, ...args);
  const rows = bills.map((b, i) => { const policy = collectionPolicy(b);
    return { sno: i + 1, d: b.bill_date, bill_no: b.bill_no, uhid: b.uhid, patient: b.patient, mobile: b.mobile, visit: b.visit === 'IP' && b.ip_no ? `IP · ${b.ip_no}` : b.visit,
      payer: PAYER_NAME[b.payer_type] || 'Self', total: r2(b.total), paid: r2(b.paid), balance: r2(b.balance), patient_due: r2(policy.patient_due), payer_pending: r2(policy.payer_pending),
      remarks: b.due_reason || b.authorization_reason || b.notes || '', _bill_id: b.id, _patient_id: b.patient_id, _due: r2(policy.patient_due) }; });
  const payer = rows.some((r) => r.payer_pending > 0.005 || r.payer !== 'Self');
  return { ...extra, no_period: true,
    kpis: [kpi('Bills', rows.length, 'number'), kpi('Balance due', sum(rows, 'balance')), ...(payer ? [kpi('Patient due', sum(rows, 'patient_due')), kpi('Payer pending', sum(rows, 'payer_pending'))] : [])],
    columns: [num('sno', 'S.No.'), date('d', 'Bill Date'), col('bill_no', 'Bill No'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('mobile', 'Mobile'), col('visit', 'Type'),
      ...(payer ? [col('payer', 'Payer')] : []), money('total', 'Bill Amount'), money('paid', 'Paid Amount'), money('balance', 'Balance Due'),
      ...(payer ? [money('patient_due', 'Patient Due'), money('payer_pending', 'Payer Pending')] : []), col('remarks', 'Remarks')],
    rows, total: ['total', 'paid', 'balance', ...(payer ? ['patient_due', 'payer_pending'] : [])] };
}

const billedWith = (where, args) => all(`SELECT b.bill_date d, p.uhid, p.name patient, bi.description item, bi.qty, round(bi.amount,2) amount, b.bill_no, b.status
  FROM bill_items bi JOIN bills b ON b.id=bi.bill_id JOIN patients p ON p.id=b.patient_id LEFT JOIN services s ON s.id=bi.service_id
  WHERE b.status<>'cancelled' AND ${where} ORDER BY b.bill_date, b.id`, ...args);

export const MGM_REPORTS = [
  { id: 'doctor_department_matrix', group: 'Revenue', title: 'Doctors revenue — OP, IP, AGS, lab, X-ray, CT, 2D echo, pharmacy', perm: F, filters: ['range'],
    run: (q) => { const { from, to } = range(q); const rows = doctorMatrix({ from, to });
      return { subtitle: 'Net income by treating doctor. AGS = inpatient income billed to Aarogyasri. X-ray, CT and 2D echo are recognised from the test name.',
        kpis: [kpi('Net revenue', sum(rows, 'total')), kpi('Doctors', rows.length, 'number')],
        columns: [col('doctor', 'Doctor'), ...MATRIX.map(([k, l]) => money(k, l)), money('total', 'Total')], rows, total: [...MATRIX.map(([k]) => k), 'total'] }; } },

  { id: 'cash_closing_reception', group: 'Finance', title: 'Reception daily cash closing — OP, IP, modes, expenses, handed over', perm: F, filters: ['range'], run: cashClosing('reception') },
  { id: 'cash_closing_pharmacy', group: 'Finance', title: 'Pharmacy daily cash closing — modes, sale returns, handed over', perm: F, filters: ['range'], run: cashClosing('pharmacy') },

  { id: 'cash_handover_register', group: 'Finance', title: 'Cash handed over to the administrator — by desk and day', perm: F, filters: ['range'],
    run: (q) => { const { from, to } = range(q);
      const rows = all(`SELECT h.handover_date d, h.handover_no, h.desk, u.name by_user, coalesce(t.name,'Administrator') handed_to, h.expected, h.declared, h.retained_cash, h.variance, h.status, h.notes
        FROM cash_handovers h JOIN users u ON u.id=h.user_id LEFT JOIN users t ON t.id=h.handed_to WHERE h.handover_date BETWEEN ? AND ? ORDER BY h.handover_date, h.id`, from, to)
        .map((h) => ({ ...h, expected: allModes(h.expected), cash: r2(modes(h.declared).cash), other: r2(allModes(h.declared) - (+modes(h.declared).cash || 0)) }));
      const live = rows.filter((r) => ['submitted', 'accepted'].includes(r.status));
      return { subtitle: 'Cash given = notes and coins handed to the administrator. Non-cash = UPI, card and bank slips declared with the handover.',
        kpis: [kpi('Cash handed over', sum(live, 'cash')), kpi('Non-cash declared', sum(live, 'other')), kpi('Variance', sum(live, 'variance'))],
        columns: [date('d', 'Date'), col('handover_no', 'Handover no'), col('desk', 'Desk'), col('by_user', 'Handed by'), col('handed_to', 'Handed to'), money('expected', 'Expected (all modes)'), money('cash', 'Cash given'), money('other', 'Non-cash declared'), money('retained_cash', 'Cash kept as float'), money('variance', 'Variance'), col('status', 'Status'), col('notes', 'Notes')],
        rows, total: ['expected', 'cash', 'other', 'retained_cash', 'variance'] }; } },

  { id: 'expense_daybook', group: 'Finance', title: 'Expenses — day by day', perm: F, filters: ['range'],
    run: (q) => { const { from, to } = range(q);
      const rows = all(`SELECT x.spent_on d, x.voucher_no, x.head, coalesce(x.remarks, x.vendor, '') particulars, x.vendor, x.mode, x.amount FROM expenses x
        WHERE ${LIVE_EXPENSE} AND x.spent_on BETWEEN ? AND ? ${q.x?.head ? 'AND x.head=?' : ''} ORDER BY x.spent_on, x.id`, from, to, ...(q.x?.head ? [q.x.head] : []));
      return { kpis: [kpi('Total expenses', sum(rows, 'amount')), kpi('Paid in cash', sum(rows.filter((r) => r.mode === 'cash'), 'amount')), kpi('Entries', rows.length, 'number')],
        columns: [date('d', 'Date'), col('voucher_no', 'Voucher'), col('head', 'Head'), col('particulars', 'Particulars'), col('vendor', 'Paid to'), col('mode', 'Mode'), money('amount', 'Amount')], rows, total: ['amount'] }; } },

  { id: 'expense_head_summary', group: 'Finance', title: 'Expenses — by head (month summary)', perm: F, filters: ['range'],
    run: (q) => { const { from, to } = range(q);
      const rows = all(`SELECT x.head, count(*) entries, round(sum(x.amount),2) amount FROM expenses x WHERE ${LIVE_EXPENSE} AND x.spent_on BETWEEN ? AND ? GROUP BY x.head ORDER BY amount DESC`, from, to);
      return { kpis: [kpi('Total expenses', sum(rows, 'amount'))], columns: [col('head', 'Expense head'), num('entries', 'Entries'), money('amount', 'Amount')], rows, total: ['entries', 'amount'],
        chart: { type: 'hbar', x: 'head', series: [{ key: 'amount', label: 'Amount' }], top: 15 } }; } },

  { id: 'cuts_register', group: 'Finance', title: 'Cuts and payouts — refunds, doctor cuts, other cuts', perm: F, filters: ['range'],
    run: (q) => { const { from, to } = range(q);
      const rows = [
        ...all(`SELECT date(r.created_at) d, 'Refund to patient' kind, p.name || ' (' || p.uhid || ') — ' || coalesce(r.reason,'') particulars, r.amount FROM refunds r JOIN patients p ON p.id=r.patient_id WHERE date(r.created_at) BETWEEN ? AND ?`, from, to),
        ...all(`SELECT date(v.paid_at) d, 'Doctor cut / payout' kind, d.name || coalesce(' — ' || v.notes,'') particulars, v.net amount FROM visiting_payouts v JOIN visiting_doctors d ON d.id=v.doctor_id WHERE v.status='paid' AND date(v.paid_at) BETWEEN ? AND ?`, from, to),
        ...all(`SELECT x.spent_on d, 'Cut (expense)' kind, x.head || coalesce(' — ' || x.remarks,'') particulars, x.amount FROM expenses x WHERE ${LIVE_EXPENSE} AND (x.head LIKE '%cut%' OR x.remarks LIKE '%cut%') AND x.spent_on BETWEEN ? AND ?`, from, to),
      ].sort((a, b) => String(a.d).localeCompare(String(b.d)));
      return { subtitle: 'Refunds, treating-doctor payouts, and expenses whose head or remark says "cut" (ambulance technician cuts, outside doctor cuts).',
        kpis: [kpi('Total cuts', sum(rows, 'amount')), ...['Refund to patient', 'Doctor cut / payout', 'Cut (expense)'].map((k) => kpi(k, sum(rows.filter((r) => r.kind === k), 'amount')))],
        columns: [date('d', 'Date'), col('kind', 'Type'), col('particulars', 'Particulars'), money('amount', 'Amount')], rows, total: ['amount'] }; } },

  { id: 'fuel_register', group: 'Finance', title: 'Fuel — diesel and petrol expenses', perm: F, filters: ['range'],
    run: (q) => { const { from, to } = range(q);
      const rows = all(`SELECT x.spent_on d, x.voucher_no, x.head, coalesce(x.remarks,'') particulars, x.vendor, x.reference, x.mode, x.amount FROM expenses x
        WHERE ${LIVE_EXPENSE} AND (x.head LIKE '%fuel%' OR x.head LIKE '%petrol%' OR x.head LIKE '%diesel%' OR x.remarks LIKE '%fuel%' OR x.remarks LIKE '%petrol%' OR x.remarks LIKE '%diesel%') AND x.spent_on BETWEEN ? AND ? ORDER BY x.spent_on, x.id`, from, to);
      return { subtitle: 'Expenses entered under a fuel, petrol or diesel head. Enter the vehicle number in the remark and the bunk bill number in the reference.',
        kpis: [kpi('Fuel total', sum(rows, 'amount'))], columns: [date('d', 'Date'), col('voucher_no', 'Voucher'), col('head', 'Head'), col('particulars', 'Vehicle / particulars'), col('vendor', 'Bunk'), col('reference', 'Bill / indent no'), col('mode', 'Mode'), money('amount', 'Amount')], rows, total: ['amount'] }; } },

  { id: 'ambulance_register', group: 'Reception', title: 'Ambulance services — patient, trip and amount', perm: R, filters: ['range'],
    run: (q) => { const { from, to } = range(q);
      const rows = billedWith("(s.code LIKE 'AMB-%' OR bi.description LIKE '%ambulance%') AND b.bill_date BETWEEN ? AND ?", [from, to]);
      return { kpis: [kpi('Trips', rows.length, 'number'), kpi('Amount', sum(rows, 'amount'))],
        columns: [date('d', 'Date'), col('uhid', 'UHID'), col('patient', 'Name'), col('item', 'Trip (from — to)'), col('bill_no', 'Bill'), money('amount', 'Amount')], rows, total: ['amount'] }; } },

  { id: 'due_list_month', group: 'Finance', title: 'Due list — patients, staff and insurance, with remarks', perm: F, filters: ['range'],
    run: (q) => { const { from, to } = range(q);
      const bills=all(`SELECT b.*,p.uhid,p.name patient,
        coalesce(nullif(b.authorization_reason,''),nullif(b.notes,''),p.payer_name,'') remarks
        FROM bills b JOIN patients p ON p.id=b.patient_id
        WHERE b.status<>'cancelled' AND b.bill_date BETWEEN ? AND ? ORDER BY b.bill_date,b.id`,from,to);
      const rows=bills.flatMap(b=>{
        const policy=collectionPolicy(b),deferred=['insurance','aarogyasri','corporate','trust'].includes(b.payer_type);
        const shared={d:b.bill_date,desk:b.bill_type==='PHARM'?'Pharmacy':'Reception',uhid:b.uhid,patient:b.patient,bill_no:b.bill_no,remarks:b.remarks};
        const patient=r2(policy.patient_due+(deferred?0:policy.payer_receivable));
        const payer=deferred?r2(policy.payer_pending+policy.payer_receivable):0;
        const result=[];
        if(patient>0.005)result.push({...shared,kind:'Patient due',due:patient});
        if(payer>0.005)result.push({...shared,kind:b.payer_type.charAt(0).toUpperCase()+b.payer_type.slice(1)+' due',due:payer});
        return result;
      });
      return { kpis: [kpi('Total due', sum(rows, 'due')), kpi('Patient due', sum(rows.filter((r) => r.kind === 'Patient due'), 'due')), kpi('Payer due', sum(rows.filter((r) => r.kind !== 'Patient due'), 'due'))],
        columns: [date('d', 'Date'), col('desk', 'Desk'), col('uhid', 'Patient ID'), col('patient', 'Patient name'), col('bill_no', 'Bill'), col('kind', 'Type'), money('due', 'Due'), col('remarks', 'Remarks')], rows, total: ['due'] }; } },

  { id: 'ip_patient_list', group: 'Reception', title: 'In-patient list — who is admitted now, bed, days, bill, paid and balance', perm: R, filters: [],
    run: (q = {}) => {
      const ward = q.x?.ward;   // one ward, opened from its line on the bed occupancy report
      const rows = all(`SELECT a.ip_no, p.id patient_id, p.uhid, p.name patient, coalesce(a.diagnosis,'') diagnosis, coalesce(u.name,'') consultant, a.admitted_at,
          trim(coalesce(w.name,'') || ' ' || coalesce(bd.bed_no,'')) ward,
          CAST(julianday(date('now','localtime')) - julianday(date(a.admitted_at)) AS INTEGER) + 1 days, a.financial_category category, a.status,
          (SELECT round(coalesce(sum(total),0),2) FROM bills x WHERE x.encounter_id=a.encounter_id AND x.status<>'cancelled') total,
          (SELECT round(coalesce(sum(paid),0),2) FROM bills x WHERE x.encounter_id=a.encounter_id AND x.status<>'cancelled') paid,
          (SELECT round(coalesce(sum(balance),0),2) FROM bills x WHERE x.encounter_id=a.encounter_id AND x.status<>'cancelled') balance,
          (SELECT x.id FROM bills x WHERE x.encounter_id=a.encounter_id AND x.bill_type='IP' AND x.status<>'cancelled' ORDER BY x.id DESC LIMIT 1) bill_id
        FROM admissions a JOIN patients p ON p.id=a.patient_id LEFT JOIN users u ON u.id=a.consultant_id LEFT JOIN beds bd ON bd.id=a.bed_id LEFT JOIN wards w ON w.id=bd.ward_id
        WHERE a.status NOT IN ('discharged','requested','cancelled') ${ward ? 'AND w.name=?' : ''} ORDER BY a.admitted_at, a.id`, ...(ward ? [ward] : []))
        .map((r, i) => ({ sno: i + 1, ...r, category: PAYER_NAME[r.category] || r.category || 'Self', due: r.balance > 0 ? r.balance : 0, advance: r.balance < 0 ? r2(-r.balance) : 0,
          state: r.status === 'admitted' ? 'Admitted' : 'Discharge in progress', _patient_id: r.patient_id, _bill_id: r.bill_id, _due: r.balance > 0 ? r.balance : 0 }));
      return { heading: `Current In-Patient List as on ${dmy(today())}`, no_period: true,
        subtitle: 'Patients in the hospital now. Days count the admission day as day 1. Balance due is what the running bill still owes; advance held is money paid above the bill so far.',
        kpis: [kpi('In-patients', rows.length, 'number'), kpi('Total billed', sum(rows, 'total')), kpi('Paid', sum(rows, 'paid')), kpi('Balance due', sum(rows, 'due')), kpi('Advance held', sum(rows, 'advance'))],
        columns: [num('sno', 'S.No.'), col('ip_no', 'IP No'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('ward', 'Ward / Bed'), col('consultant', 'Consultant'), col('diagnosis', 'Diagnosis'),
          col('admitted_at', 'Admitted On', 'datetime'), num('days', 'Days'), col('category', 'Category'), col('state', 'Status'), money('total', 'Bill Amount'), money('paid', 'Paid Amount'), money('due', 'Balance Due'), money('advance', 'Advance Held')],
        rows, total: ['total', 'paid', 'due', 'advance'] }; } },

  { id: 'collection_op_ip', group: 'Reception', title: 'Collection report — OP / IP detailed, with summary', perm: R, filters: ['range', 'encounter_type', 'mode', 'doctor', 'cashier', 'referral'],
    run: (q) => {
      const { from, to } = range(q), w = ['p.cancelled=0', 'p.pay_date BETWEEN ? AND ?', `${receiptDeskSql()}='reception'`], args = [from, to];
      if (q.mode) { w.push('p.mode=?'); args.push(q.mode); }
      if (q.doctor_id) { w.push('coalesce(b.doctor_id,e.doctor_id)=?'); args.push(q.doctor_id); }
      if (q.user_id) { w.push('p.received_by=?'); args.push(q.user_id); }
      if (q.referral_id) { w.push('pt.referral_doctor_id=?'); args.push(q.referral_id); }
      if (q.encounter_type) { w.push(`${VISIT_SQL}=?`); args.push(q.encounter_type); }
      // every receipt of the period in the order the money came in; a refund is a line of its own with a minus amount.
      // Bill Amount = the bill before its discount; Pending = what the bill still owed right after this receipt.
      const paid = tagReceiptRows(all(`SELECT p.id, p.bill_id, p.receipt_no, p.created_at paid_at, b.bill_no, b.bill_date, b.total bill_total, b.discount bill_disc, pt.id patient_id, pt.uhid, pt.name patient,
          ${VISIT_SQL} visit, (SELECT a.ip_no FROM admissions a WHERE a.encounter_id=b.encounter_id ORDER BY a.id DESC LIMIT 1) ip_no,
          b.balance + (SELECT coalesce(sum(x.amount),0) FROM payments x WHERE x.bill_id=p.bill_id AND x.cancelled=0 AND (x.created_at > p.created_at OR (x.created_at=p.created_at AND x.id>p.id))) pending_after,
          p.mode, p.amount, coalesce(u.name,'') cashier
        FROM payments p JOIN bills b ON b.id=p.bill_id JOIN patients pt ON pt.id=p.patient_id
        LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN users u ON u.id=p.received_by
        WHERE ${w.join(' AND ')} ORDER BY p.created_at, p.id`, ...args));
      const all_ = !q.encounter_type, ipOnly = q.encounter_type === 'IP';
      let n = 0;
      const rows = paid.map((r) => ({ sno: ++n, visit: r.visit, at: r.paid_at, uhid: r.uhid, patient: r.patient, receipt_no: r.receipt_no, bill_no: r.bill_no, bill_date: r.bill_date,
        ip_no: r.visit === 'IP' ? r.ip_no || '' : '', kind: RECEIPT_KIND[r.kind] || 'Payment', bill_total: r2(r.bill_total + r.bill_disc), bill_disc: r2(r.bill_disc), amount: r2(r.amount),
        pending: r2(Math.max(0, r.pending_after)), mode: `${MODE_NAME[r.mode] || r.mode}${r.amount < 0 ? ' refund' : ''}`, cashier: r.cashier, _patient_id: r.patient_id, _bill_id: r.bill_id }));
      const inflow = (list) => r2(list.filter((r) => r.amount > 0).reduce((s, r) => s + r.amount, 0));
      const outflow = (list) => r2(-list.filter((r) => r.amount < 0).reduce((s, r) => s + r.amount, 0));
      const net = (list) => r2(list.reduce((s, r) => s + r.amount, 0));
      // a bill with two receipts in the period is one bill: its amount and discount are counted once in the total line
      const bills = new Map(); for (const r of paid) bills.set(r.bill_id, r);
      const totals = { bill_total: r2([...bills.values()].reduce((s, r) => s + r.bill_total + r.bill_disc, 0)), bill_disc: r2([...bills.values()].reduce((s, r) => s + r.bill_disc, 0)), amount: net(paid) };
      const GROUP = (m) => (m === 'cash' ? 'cash' : /card/.test(m) ? 'card' : ['upi', 'bank_transfer', 'netbanking', 'wallet', 'online'].includes(m) ? 'online' : 'other');
      const by = (g) => inflow(paid.filter((r) => GROUP(r.mode) === g));
      const summary = { cash: by('cash'), card: by('card'), online: by('online'), other: by('other'), received: inflow(paid), refund: outflow(paid), net: net(paid) };
      const byMode = new Map(); for (const r of paid) byMode.set(r.mode, r2((byMode.get(r.mode) || 0) + r.amount));
      const modes = [...byMode].sort((a, b) => b[1] - a[1]).map(([m, v], i) => ({ sno: i + 1, mode: MODE_NAME[m] || m, amount: v }));
      // money the payers sent in (insurance, Aarogyasri, corporate) is collection too, but it is not a patient receipt: it has a table of its own
      const payer = q.doctor_id || q.user_id || q.referral_id ? [] : all(`SELECT r.received_on d, r.receipt_no, s.payer_name, s.mode payer_type, b.bill_no, pt.uhid, pt.name patient, r.mode, r.amount
        FROM settlement_receipts r JOIN bill_settlements s ON s.id=r.settlement_id JOIN bills b ON b.id=s.bill_id JOIN patients pt ON pt.id=b.patient_id LEFT JOIN encounters e ON e.id=b.encounter_id
        WHERE r.received_on BETWEEN ? AND ? AND b.bill_type<>'PHARM' ${q.mode ? 'AND r.mode=?' : ''} ${q.encounter_type ? `AND ${VISIT_SQL}=?` : ''} ORDER BY r.received_on, r.id`,
        from, to, ...(q.mode ? [q.mode] : []), ...(q.encounter_type ? [q.encounter_type] : []))
        .map((r, i) => ({ sno: i + 1, ...r, payer_name: r.payer_name || PAYER_NAME[r.payer_type] || r.payer_type, mode: MODE_NAME[r.mode] || r.mode }));
      const payerIn = sum(payer, 'amount');
      const discount = r2(all(`SELECT coalesce(sum(b.discount),0) d FROM bills b LEFT JOIN encounters e ON e.id=b.encounter_id
        WHERE b.status<>'cancelled' AND b.bill_type<>'PHARM' AND b.bill_date BETWEEN ? AND ? ${q.encounter_type ? `AND ${VISIT_SQL}=?` : ''}`, from, to, ...(q.encounter_type ? [q.encounter_type] : []))[0]?.d);
      const op = paid.filter((r) => r.visit === 'OP'), ip = paid.filter((r) => r.visit === 'IP');
      const split = [['OP', op], ['IP', ip]].map(([visit, list]) => ({ visit, receipts: list.length, received: inflow(list), refund: outflow(list), net: net(list) }));
      return {
        heading: `${q.encounter_type || 'OP and IP'} Detailed Report from ${dmy(from)} to ${dmy(to)}`,
        subtitle: `Receipts taken at the reception counters${q.encounter_type ? `, ${q.encounter_type} only` : ''}. OP or IP follows the visit of the bill. A bill with more than one receipt is counted once in the Bill Amount and Discount totals. Pharmacy counter receipts are in the pharmacy reports.`,
        print_kpis: false, print_note: false, total_label: 'Total Received Amount',
        kpis: [...(all_ ? [kpi('OP collection', net(op)), kpi('IP collection', net(ip))] : []), kpi('Receipts', paid.length, 'number'), kpi('Total collected', summary.received), kpi('Refunds', summary.refund),
          kpi('Collected (minus refund)', summary.net), ...(payerIn ? [kpi('Received from payers', payerIn)] : []), kpi('Discounts given', discount)],
        columns: [num('sno', 'S.No.'), ...(all_ ? [col('visit', 'Type')] : []), col('at', 'Paid Date', 'datetime'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('receipt_no', 'Receipt No.'),
          col('bill_no', 'Bill No'), date('bill_date', 'Bill Date'), ...(ipOnly ? [col('ip_no', 'IP No'), col('kind', 'Receipt')] : []),
          money('bill_total', 'Bill Amount'), money('bill_disc', 'Discount'), money('amount', 'Paid Amount'), money('pending', 'Pending Amount'), col('mode', 'Payment Type'), col('cashier', 'Created By')],
        rows, totals,
        blocks: [
          { title: 'Summary', columns: [money('cash', 'Amount Collected In Cash'), money('card', 'Amount Collected In Card'), money('online', 'Amount Collected In Online'),
            ...(summary.other ? [money('other', 'Amount Collected In Cheque / Other')] : []), money('received', 'Total Amount Collected'), money('refund', 'Total Refund'), money('net', 'Total Collected (minus Refund)')], rows: [summary] },
          ...(all_ ? [{ title: 'OP and IP', columns: [col('visit', 'Type'), num('receipts', 'Receipts'), money('received', 'Amount Collected'), money('refund', 'Refund'), money('net', 'Collected (minus Refund)')],
            rows: split, total: ['receipts', 'received', 'refund', 'net'] }] : []),
          { title: 'Payments', columns: [num('sno', 'S.No.'), col('mode', 'Payment Mode'), money('amount', 'Amount')], rows: modes, total: ['amount'] },
          ...(payer.length ? [{ title: 'Money received from payers (insurance, Aarogyasri, corporate) — not counted above', columns: [num('sno', 'S.No.'), date('d', 'Received On'), col('receipt_no', 'Receipt No.'),
            col('payer_name', 'Payer'), col('bill_no', 'Bill No'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('mode', 'Payment Mode'), money('amount', 'Amount')], rows: payer, total: ['amount'] }] : []),
        ],
      };
    } },

  /* The bills behind "Due today" and "Patient receivables" on the reception dashboard: one line a bill, the same bills and the same balance the dashboard adds up. */
  { id: 'dues_of_day', group: 'Reception', title: 'Dues of the day — bills of that day not fully paid', perm: R, filters: ['asof'],
    run: (q) => openDues('b.bill_date=?', [q.to], { heading: `Due Report of ${dmy(q.to)}`, subtitle: 'Bills raised on this day that still carry a balance. Balance due = patient due + payer pending.' }) },
  { id: 'dues_open', group: 'Reception', title: 'All open dues — every bill with a balance', perm: R, filters: ['asof', 'encounter_type'],
    run: (q) => openDues(`b.bill_date<=?${q.encounter_type ? ` AND ${VISIT_SQL}=?` : ''}`, [q.to, ...(q.encounter_type ? [q.encounter_type] : [])],
      { heading: `Open Dues as on ${dmy(q.to)}${q.encounter_type ? ` — ${q.encounter_type}` : ''}`, subtitle: 'Every bill that still carries a balance, oldest first. The running bill of a patient who is still admitted is included. Pharmacy bills are in the pharmacy due report.' }) },

  { id: 'due_report', group: 'Reception', title: 'Due report — pending and excess by bill', perm: R, filters: ['range', 'encounter_type', 'dueexcess'],
    run: (q) => {
      const { from, to } = range(q), w = ["b.status<>'cancelled'", 'b.bill_date BETWEEN ? AND ?'], args = [from, to];
      if (q.encounter_type) { w.push(`${VISIT_SQL}=?`); args.push(q.encounter_type); }
      const bills = all(`SELECT b.*, pt.uhid, pt.name patient, coalesce(pt.mobile,'') mobile,
          (SELECT group_concat(s.reason,'; ') FROM bill_settlements s WHERE s.bill_id=b.id AND s.mode IN ('due','credit') AND s.status<>'cancelled' AND s.reason IS NOT NULL AND s.reason<>'') due_reason
        FROM bills b JOIN patients pt ON pt.id=b.patient_id LEFT JOIN encounters e ON e.id=b.encounter_id
        WHERE ${w.join(' AND ')} ORDER BY b.bill_date, b.id`, ...args);
      let n = 0;
      const rows = bills.flatMap((b) => {
        const policy = collectionPolicy(b), deferred = ['insurance', 'aarogyasri', 'corporate', 'trust'].includes(b.payer_type);
        const due = r2(policy.patient_due + (deferred ? 0 : policy.payer_receivable)), excess = b.balance < -0.5 ? r2(-b.balance) : 0;
        if (q.dueexcess === 'due' ? due <= 0.5 : q.dueexcess === 'excess' ? excess <= 0.5 : (due <= 0.5 && excess <= 0.5)) return [];
        return [{ sno: ++n, d: b.bill_date, uhid: b.uhid, patient: b.patient, bill_no: b.bill_no, mobile: b.mobile,
          status: excess > 0.5 ? 'Excess' : b.paid > 0 ? 'Part paid' : 'Pending', total: r2(b.total), paid: r2(b.paid), due, excess,
          remarks: b.due_reason || b.authorization_reason || b.notes || '', _bill_id: b.id, _patient_id: b.patient_id, _due: due }];
      });
      return { subtitle: `Due report from ${dmy(from)} to ${dmy(to)}${q.encounter_type ? ` · ${q.encounter_type}` : ''}. Due is what the patient still owes; excess is money held beyond the bill.`,
        kpis: [kpi('Bills listed', rows.length, 'number'), kpi('Total due', sum(rows, 'due')), kpi('Total excess', sum(rows, 'excess'))],
        columns: [num('sno', 'S.No.'), date('d', 'Date'), col('uhid', 'Patient Id'), col('patient', 'Patient name'), col('bill_no', 'Bill number'), col('mobile', 'Mobile number'), col('status', 'Payment status'),
          money('total', 'Bill amount'), money('paid', 'Paid amount'), money('due', 'Due'), money('excess', 'Excess'), col('remarks', 'Remarks')],
        rows, total: ['total', 'paid', 'due', 'excess'] };
    } },

  /* The old system's category-wise report, four ways: Summary (one line a category), Detailed (every service line),
     Toggle down (the categories, each opening to its service lines) and Doctor wise (the bills of each consultant). */
  { id: 'category_wise', group: 'Reception', title: 'Category-wise report — summary, detailed, toggle down, doctor-wise', perm: R, filters: ['range', 'svc_category', 'report_type', 'biller', 'encounter_type', 'doctor', 'referral'],
    run: (q) => {
      const { from, to } = range(q);
      // every charge line of the bills of the period, with the category the old register would file it under
      const items = chargeLines(q);
      const type = ['summary', 'detailed', 'toggle', 'doctor'].includes(q.report_type) ? q.report_type : 'summary';
      const lineCount = (n) => `${n} line${n === 1 ? '' : 's'}`;
      const grand = sum(items, 'amount'), units = sum(items, 'qty');
      const byCat = new Map();
      for (const r of items) { const c = byCat.get(r.category) || { name: r.category, qty: 0, amount: 0, lines: 0 }; c.qty = r2(c.qty + r.qty); c.amount = r2(c.amount + r.amount); c.lines++; byCat.set(r.category, c); }
      const cats = [...byCat.values()].sort((a, b) => a.name.localeCompare(b.name));
      const TITLE = { summary: 'Summary', detailed: 'Detailed', toggle: 'Toggle Down', doctor: 'Doctor Wise' }[type];
      const by = q.user_id ? one('SELECT name FROM users WHERE id=?', q.user_id) : '';
      const base = {
        heading: `Category Wise Report ${TITLE} from ${dmy(from)} to ${dmy(to)}${q.encounter_type ? ` in '${q.encounter_type}'` : ''}${by ? ` by '${by}'` : ''}`,
        subtitle: 'Charges on the bills of the period, by bill date. Pharmacy counter sales are in the pharmacy sales report.',
        print_kpis: false, print_note: false,
        kpis: [kpi('Total amount', grand), kpi('Categories', cats.length, 'number'), kpi('Charge lines', items.length, 'number'), kpi('Bills', new Set(items.map((r) => r.bid)).size, 'number')],
      };
      if (type === 'summary') return { ...base, columns: [num('sno', 'S.No.'), col('name', 'Name'), num('qty', 'Quantity'), money('amount', 'Total Amount')],
        rows: cats.map((c, i) => ({ sno: i + 1, name: c.name, qty: c.qty, amount: c.amount })), totals: { qty: units, amount: grand } };
      // a reviewer asks of every line: whose bill, OP or IP, under which doctor, who referred, who billed it
      const lineCols = [num('sno', 'Sl.No'), col('at', 'Bill Date', 'datetime'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('visit', 'OP / IP'), col('bill_no', 'Order No'), col('category', 'Category'), col('service', 'Service'),
        num('qty', 'Qty'), col('doctor', 'Consultant Name'), col('referred_by', 'Referred By'), col('billed_by', 'Billed By'), col('disc', 'Is Discount Bill'), money('amount', 'Total')];
      const sorted = [...items].sort((a, b) => a.category.localeCompare(b.category) || a.at.localeCompare(b.at));
      if (type === 'detailed') return { ...base, columns: lineCols, rows: sorted.map((r, i) => ({ sno: i + 1, ...r })), totals: { qty: units, amount: grand } };
      if (type === 'toggle') {
        // the categories; each opens to its service lines. On screen a category is pressed to open it; paper and Excel carry the ones that are open.
        const rows = [];
        for (const c of cats) { let n = 0; rows.push({ _head: c.name, _note: lineCount(c.lines), category: c.name, service: lineCount(c.lines), qty: c.qty, amount: c.amount, bold: true }); for (const r of sorted) if (r.category === c.name) rows.push({ sno: ++n, _in: c.name, ...r }); }
        return { ...base, columns: lineCols, rows, totals: { qty: units, amount: grand }, collapsible: true, group_label: 'categories', sortable: false };
      }
      // doctor wise: one line per bill and category under each consultant, as the old register listed them
      const per = new Map();
      for (const r of items) { const key = `${r.bid}|${r.category}`, cur = per.get(key) || { at: r.at, uhid: r.uhid, patient: r.patient, visit: r.visit, bill_no: r.bill_no, category: r.category, doctor: r.doctor, referred_by: r.referred_by, billed_by: r.billed_by, disc: 'No', amount: 0, _patient_id: r._patient_id, _bill_id: r._bill_id };
        cur.amount = r2(cur.amount + r.amount); if (r.disc === 'YES') cur.disc = 'YES'; per.set(key, cur); }
      const detail = [...per.values()], rows = [];
      for (const name of [...new Set(detail.map((r) => r.doctor))].sort()) {
        const list = detail.filter((r) => r.doctor === name).sort((a, b) => a.category.localeCompare(b.category) || a.at.localeCompare(b.at)); let n = 0;
        rows.push({ _head: name, _note: lineCount(list.length), doctor: name, bill_no: lineCount(list.length), amount: sum(list, 'amount'), bold: true });
        for (const r of list) rows.push({ sno: ++n, _in: name, ...r });
      }
      return { ...base, columns: [num('sno', 'Sl.No'), col('at', 'Bill Date', 'datetime'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('visit', 'OP / IP'), col('bill_no', 'Order No'), col('category', 'Category'),
        col('doctor', 'Consultant Name'), col('referred_by', 'Referred By'), col('billed_by', 'Billed By'), col('disc', 'Is Discount Bill'), money('amount', 'Total')], rows, totals: { amount: grand }, collapsible: true, group_label: 'consultants', open_all: true, sortable: false };
    } },

  { id: 'doctor_wise', group: 'Reception', title: 'Doctor-wise report — every charge under each doctor: OP, IP, lab, scans, procedures, pharmacy', perm: [R, 'reports.view', F],
    filters: ['range', 'doctor', 'svc_category', 'encounter_type', 'biller', 'referral', 'report_type'],
    options: { report_type: [['summary', 'Summary'], ['detailed', 'Detailed'], ['toggle', 'Toggle down']] },
    run: (q) => {
      const { from, to } = range(q);
      // the same charge lines as the category-wise report, with the pharmacy counter bills, read under the doctor of the bill
      const items = chargeLines(q, { pharmacy: true });
      const type = ['detailed', 'toggle'].includes(q.report_type) ? q.report_type : 'summary';
      const grand = sum(items, 'amount');
      const cats = SERVICE_CATEGORIES.filter((c) => items.some((r) => r.category === c));
      const key = (c) => `c${SERVICE_CATEGORIES.indexOf(c)}`;
      const by = new Map();
      for (const r of items) {
        const d = by.get(r._doctor_id) || { doctor: r.doctor, _doctor_id: r._doctor_id, bills: new Set(), lines: 0, total: 0, ...Object.fromEntries(cats.map((c) => [key(c), 0])) };
        d[key(r.category)] = r2(d[key(r.category)] + r.amount); d.total = r2(d.total + r.amount); d.lines++; d.bills.add(r.bid); by.set(r._doctor_id, d);
      }
      const doctors = [...by.values()].sort((a, b) => b.total - a.total || a.doctor.localeCompare(b.doctor));
      // two doctors of one name are two lines: the second is told apart by a number
      const named = new Map();
      for (const d of doctors) { const n = (named.get(d.doctor) || 0) + 1; named.set(d.doctor, n); if (n > 1) d.doctor = `${d.doctor} (${n})`; }
      const TITLE = { summary: 'Summary', detailed: 'Detailed', toggle: 'Toggle Down' }[type];
      const base = {
        heading: `Doctor Wise Report ${TITLE} from ${dmy(from)} to ${dmy(to)}${q.encounter_type ? ` in '${q.encounter_type}'` : ''}`,
        subtitle: 'Every charge on the bills of the period, by bill date, under the doctor of the bill or of the visit. Amounts are the charge lines before any discount on the whole bill.',
        print_kpis: false, print_note: false,
        kpis: [kpi('Total amount', grand), kpi('Doctors', doctors.length, 'number'), kpi('Charge lines', items.length, 'number'), kpi('Bills', new Set(items.map((r) => r.bid)).size, 'number')],
      };
      if (type === 'summary') return { ...base, columns: [num('sno', 'S.No.'), col('doctor', 'Doctor'), num('bills', 'Bills'), ...cats.map((c) => money(key(c), c)), money('total', 'Total')],
        rows: doctors.map((d, i) => ({ ...d, sno: i + 1, bills: d.bills.size })), category_keys: Object.fromEntries(cats.map((c) => [key(c), c])),
        totals: { bills: new Set(items.map((r) => r.bid)).size, ...Object.fromEntries(cats.map((c) => [key(c), sum(doctors, key(c))])), total: grand } };
      const lineCols = [num('sno', 'Sl.No'), col('doctor', 'Doctor'), col('at', 'Bill Date', 'datetime'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('visit', 'OP / IP'), col('bill_no', 'Bill No'),
        col('category', 'Category'), col('service', 'Service'), num('qty', 'Qty'), col('referred_by', 'Referred By'), col('billed_by', 'Billed By'), col('disc', 'Is Discount Bill'), money('amount', 'Total')];
      const order = new Map(doctors.map((d, i) => [d._doctor_id, i]));
      const sorted = [...items].sort((a, b) => order.get(a._doctor_id) - order.get(b._doctor_id) || a.category.localeCompare(b.category) || a.at.localeCompare(b.at));
      if (type === 'detailed') return { ...base, columns: lineCols, rows: sorted.map((r, i) => ({ sno: i + 1, ...r })), totals: { qty: sum(items, 'qty'), amount: grand } };
      const rows = [], lineCount = (n) => `${n} line${n === 1 ? '' : 's'}`;
      for (const d of doctors) { let n = 0; rows.push({ _head: d.doctor, _note: lineCount(d.lines), doctor: d.doctor, amount: d.total, bold: true }); for (const r of sorted) if (r._doctor_id === d._doctor_id) rows.push({ sno: ++n, _in: d.doctor, ...r }); }
      return { ...base, columns: lineCols, rows, totals: { amount: grand }, collapsible: true, group_label: 'doctors', sortable: false };
    } },

  { id: 'referral_statement', group: 'Finance', title: 'Referral statement — patient, referred by, final, discount, proceeds', perm: F, filters: ['range'],
    run: (q) => { const { from, to } = range(q);
      const ref = +q.x?.referral_id || 0;   // one referrer, opened from their line on the referral summary
      const rows = all(`SELECT min(b.bill_date) d, p.id _patient_id, p.uhid, p.name patient, coalesce(rd.name, rh.name) referred_by, CASE WHEN rd.id IS NOT NULL THEN rd.kind ELSE rh.kind END source_kind,
          round(sum(b.gross + b.tax),2) final, round(sum(b.discount),2) disc, round(sum(b.total),2) proceeds, round(sum(b.paid),2) paid,
          group_concat(DISTINCT b.bill_type || CASE WHEN b.payer_type IN ('self','credit') THEN '' ELSE ' ' || upper(b.payer_type) END) remarks
        FROM bills b JOIN patients p ON p.id=b.patient_id LEFT JOIN referral_sources rd ON rd.id=p.referral_doctor_id LEFT JOIN referral_sources rh ON rh.id=p.referral_hospital_id
        WHERE b.status<>'cancelled' AND (rd.id IS NOT NULL OR rh.id IS NOT NULL) ${ref ? 'AND (rd.id=? OR rh.id=?)' : ''} AND b.bill_date BETWEEN ? AND ? GROUP BY p.id ORDER BY d, p.id`, ...(ref ? [ref, ref] : []), from, to).map((r, i) => ({ sno: i + 1, ...r }));
      return { subtitle: 'One line per referred patient billed in the period. Proceeds = final − discount. The amount paid to the referrer is not stored in the HMS; enter it under Expenses with a "cut" head so it shows in Cuts and payouts.',
        kpis: [kpi('Patients', rows.length, 'number'), kpi('Final', sum(rows, 'final')), kpi('Discount', sum(rows, 'disc')), kpi('Proceeds', sum(rows, 'proceeds'))],
        columns: [num('sno', 'S.No'), date('d', 'Date'), col('uhid', 'UHID'), col('patient', 'Patient name'), col('referred_by', 'Doctor / referred by'), money('final', 'Final'), money('disc', 'Disc'), money('proceeds', 'Proce'), col('remarks', 'Remarks'), money('paid', 'Paid by patient')],
        rows, total: ['final', 'disc', 'proceeds', 'paid'] }; } },
];
