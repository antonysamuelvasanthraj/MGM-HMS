/**
 * The lists behind the figures.
 *
 * A total on a report — a department, a category, a payment mode, a doctor, a day, a medicine — opens one of these lists,
 * narrowed to exactly what the total counted, so the list adds up to the figure. They are reports like any other (the same
 * sheet, print, Excel and CSV) but are opened from a line, not from the menu (`hidden`): what the line stood for comes
 * in `q.x`. server/report-open.js says which line opens which list.
 *
 * Every list names the bill, the patient, the doctor, who referred and who billed wherever the data has it, so a reviewer
 * can see whose line it is without opening anything else.
 */
import { all, one } from './db.js';
import { can } from './auth.js';
import { SEGMENTS, cashFlow } from './accounting.js';
import * as M from './metrics.js';
import { receiptDeskSql } from './receipt-desk.js';

const r2 = M.r2;
const col = (key, label, type = 'text') => ({ key, label, type });
const money = (k, l) => col(k, l, 'money');
const num = (k, l) => col(k, l, 'number');
const date = (k, l) => col(k, l, 'date');
const kpi = (label, value, type = 'money') => ({ label, value, type });
const sum = (rows, k) => r2(rows.reduce((s, r) => s + (+r[k] || 0), 0));
const V = 'reports.view', F = 'finance.view', R = 'reports.reception', P = 'reports.pharmacy';
const csv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const MODE = { cash: 'Cash', upi: 'UPI', debit_card: 'Debit card', credit_card: 'Credit card', card: 'Card', bank_transfer: 'Bank transfer', cheque: 'Cheque', netbanking: 'Net banking', wallet: 'Wallet' };
const VISIT = "CASE WHEN b.bill_type='IP' OR e.kind='IP' THEN 'IP' ELSE 'OP' END";
const CARE = "CASE WHEN b.bill_type='IP' OR e.kind='IP' THEN 'IP' WHEN e.kind='EMG' THEN 'ER' ELSE 'OP' END";
const BILL_DEPT = "coalesce(dp.name,CASE b.bill_type WHEN 'LAB' THEN 'Laboratory' WHEN 'IMAGING' THEN 'Imaging' WHEN 'PHARM' THEN 'Pharmacy' WHEN 'IP' THEN 'IPD' ELSE 'Unassigned' END)";
const REFERRED = "coalesce(rd.name, rh.name, '')";
const REF_JOIN = 'LEFT JOIN referral_sources rd ON rd.id=p.referral_doctor_id LEFT JOIN referral_sources rh ON rh.id=p.referral_hospital_id';
/** The bill a voucher was posted for: the bill itself, the bill of the payer settlement, or the bill a return was taken on. */
const VOUCHER_BILL = `CASE WHEN v.source='bill' THEN v.source_id WHEN v.source='settlement' THEN (SELECT s.bill_id FROM bill_settlements s WHERE s.id=v.source_id)
  WHEN v.source='sales_return' THEN (SELECT sr.bill_id FROM sales_returns sr WHERE sr.id=v.source_id) END`;
const NO_DOCTOR = "v.source='bill' AND v.source_id IN (SELECT b0.id FROM bills b0 LEFT JOIN encounters e0 ON e0.id=b0.encounter_id WHERE coalesce(b0.doctor_id,e0.doctor_id) IS NULL)";
const OF_DOCTOR = "v.source='bill' AND v.source_id IN (SELECT b0.id FROM bills b0 LEFT JOIN encounters e0 ON e0.id=b0.encounter_id WHERE coalesce(b0.doctor_id,e0.doctor_id) = ?)";
/** The doctor and the payer the doctors' revenue sheet files a posting under: those of the bill, when the posting is a bill's. */
const SHEET_DOCTOR = `coalesce((SELECT u0.name FROM bills b0 LEFT JOIN encounters e0 ON e0.id=b0.encounter_id LEFT JOIN users u0 ON u0.id=coalesce(b0.doctor_id,e0.doctor_id)
  WHERE v.source='bill' AND b0.id=v.source_id),'Direct / unassigned')`;
const SHEET_PAYER = "coalesce((SELECT b0.payer_type FROM bills b0 WHERE v.source='bill' AND b0.id=v.source_id),'')";
/** A login that reports on one desk only is shown that desk's bills and receipts, whatever the line it came from asked for. */
const deskOf = (user) => (can(user, V) || can(user, F) || (can(user, R) && can(user, P)) ? null : can(user, P) ? 'pharmacy' : 'reception');
const narrowed = (q, user) => { const desk = deskOf(user); if (desk) q.x = { ...(q.x || {}), desk }; return q.x || {}; };   // kept on q, so the filter line of the report says the desk that was read

export const LIST_REPORTS = [
  /* what was earned, bill by bill — the same journal lines the revenue reports add up */
  { id: 'list_revenue', group: 'Revenue', title: 'Revenue by bill — from the books', perm: [V, F], hidden: true, filters: ['range', 'segment', 'category', 'doctor'],
    run: (q) => {
      const x = q.x || {}, w = ["a.type='income'", 'v.voucher_date BETWEEN ? AND ?'], args = [q.from, q.to];
      const segs = csv(x.segs).filter((s) => SEGMENTS.includes(s));   // several departments reported as one line (IP = beds, ICU, nursing, packages)
      if (segs.length) { w.push(`coalesce(l.segment,'OTHER') IN (${segs.map(() => '?').join(',')})`); args.push(...segs); }
      else if (q.segment) { w.push('l.segment=?'); args.push(q.segment); }
      if (x.cat) { w.push("coalesce(l.category,'self')=?"); args.push(x.cat); }
      else if (q.category) { w.push('l.category=?'); args.push(q.category); }
      if (x.no_doctor) w.push(NO_DOCTOR);
      else if (q.doctor_id) { w.push(OF_DOCTOR); args.push(q.doctor_id); }
      if (x.doctor) { w.push(`${SHEET_DOCTOR}=?`); args.push(x.doctor); }
      if (x.payer) { w.push(`${SHEET_PAYER}=?`); args.push(x.payer); }
      if (x.payer_not) { w.push(`${SHEET_PAYER}<>?`); args.push(x.payer_not); }
      if (x.bills_only) w.push("v.source='bill'");
      if (x.kind === 'IP' || x.kind === 'NOTIP') w.push(`coalesce((SELECT e2.kind FROM bills b2 JOIN encounters e2 ON e2.id=b2.encounter_id WHERE v.source='bill' AND b2.id=v.source_id),'OP') ${x.kind === 'IP' ? '=' : '<>'} 'IP'`);
      const rows = all(`SELECT v.voucher_date d, b.id _bill_id, b.bill_no, b.bill_type, ${VISIT} visit, p.id _patient_id, p.uhid, p.name patient, coalesce(du.name,'') doctor, ${REFERRED} referred_by,
          CASE WHEN b.id IS NULL THEN min(v.id) END _voucher_id, CASE WHEN b.id IS NULL THEN min(v.voucher_no) || ' · ' || coalesce(min(v.narration),'') ELSE '' END particulars,
          round(sum(CASE WHEN a.subtype='revenue' THEN l.credit-l.debit ELSE 0 END),2) gross,
          round(sum(CASE WHEN a.system_key='discount_allowed' THEN l.debit-l.credit ELSE 0 END),2) discount,
          round(sum(CASE WHEN a.system_key='free_treatment' THEN l.debit-l.credit ELSE 0 END),2) free,
          round(sum(CASE WHEN a.system_key='sales_returns' THEN l.debit-l.credit ELSE 0 END),2) returns,
          round(sum(CASE WHEN a.system_key='package_adjustment' THEN l.debit-l.credit ELSE 0 END),2) package_adj,
          round(sum(l.credit-l.debit),2) net
        FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN accounts a ON a.id=l.account_id
          LEFT JOIN bills b ON b.id=${VOUCHER_BILL} LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN patients p ON p.id=b.patient_id
          LEFT JOIN users du ON du.id=coalesce(b.doctor_id,e.doctor_id) ${REF_JOIN}
        WHERE ${w.join(' AND ')} GROUP BY v.voucher_date, coalesce(b.id, -v.id) ORDER BY v.voucher_date, min(v.id) LIMIT 8000`, ...args);
      const other = rows.some((r) => r.particulars);
      return { subtitle: 'Recognised revenue from the books, one line a bill and day. Net = gross less discount, free treatment, returns and package adjustments.',
        kpis: [kpi('Lines', rows.length, 'number'), kpi('Gross', sum(rows, 'gross')), kpi('Net', sum(rows, 'net'))],
        columns: [date('d', 'Date'), col('bill_no', 'Bill No'), col('bill_type', 'Type'), col('visit', 'OP / IP'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('doctor', 'Doctor'), col('referred_by', 'Referred By'),
          ...(other ? [col('particulars', 'Voucher (no bill)')] : []), money('gross', 'Gross'), money('discount', 'Discount'), money('free', 'Free'), money('returns', 'Returns'), money('package_adj', 'Package adj.'), money('net', 'Net')],
        rows, total: ['gross', 'discount', 'free', 'returns', 'package_adj', 'net'] };
    } },

  /* the bills of a period, by bill date */
  { id: 'list_bills', group: 'Reception', title: 'Bills — whose, under which doctor, referred and billed by whom', perm: [V, F, R, P], hidden: true, filters: ['range', 'category', 'doctor', 'encounter_type'],
    run: (q, user) => {
      const x = narrowed(q, user), w = ['b.bill_date BETWEEN ? AND ?'], args = [q.from, q.to];
      if (x.status === 'cancelled') w.push("b.status='cancelled'"); else if (x.status !== 'any') w.push("b.status<>'cancelled'");
      if (x.cat) { w.push("coalesce(b.payer_type,'self')=?"); args.push(x.cat); }
      else if (q.category) { w.push('b.payer_type=?'); args.push(q.category); }
      if (x.no_doctor) w.push('coalesce(b.doctor_id,e.doctor_id) IS NULL');
      else if (q.doctor_id) { w.push('coalesce(b.doctor_id,e.doctor_id)=?'); args.push(q.doctor_id); }
      if (q.encounter_type) { w.push(`${VISIT}=?`); args.push(q.encounter_type); }
      if (x.care) { w.push(`${CARE}=?`); args.push(x.care); }
      if (x.department) { w.push(`${BILL_DEPT}=?`); args.push(x.department); }
      if (x.bill_type) { w.push('b.bill_type=?'); args.push(x.bill_type); }
      if (x.desk === 'pharmacy') w.push("b.bill_type='PHARM'"); else if (x.desk === 'reception') w.push("b.bill_type<>'PHARM'");
      if (x.uhid) { w.push('p.uhid=?'); args.push(x.uhid); }
      if (x.due) w.push('b.balance > 0.005');
      const rows = all(`SELECT b.id _bill_id, b.bill_no, b.bill_date, b.bill_type, ${VISIT} visit, p.id _patient_id, p.uhid, p.name patient, coalesce(du.name,'') doctor, ${REFERRED} referred_by,
          coalesce(cu.name,'') billed_by, coalesce(b.payer_type,'self') category, round(b.total + b.discount,2) gross, b.discount, b.total, b.paid, b.covered_amount covered, b.waived_amount free, b.balance, b.status
        FROM bills b JOIN patients p ON p.id=b.patient_id LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN users du ON du.id=coalesce(b.doctor_id,e.doctor_id)
          LEFT JOIN departments dp ON dp.id=du.department_id LEFT JOIN users cu ON cu.id=b.created_by ${REF_JOIN}
        WHERE ${w.join(' AND ')} ORDER BY b.bill_date, b.id LIMIT 8000`, ...args);
      return { subtitle: 'By bill date. Paid is what has been received against each bill so far.',
        kpis: [kpi('Bills', rows.length, 'number'), kpi('Net billed', sum(rows, 'total')), kpi('Paid', sum(rows, 'paid')), kpi('Balance', sum(rows, 'balance'))],
        columns: [col('bill_no', 'Bill No'), date('bill_date', 'Bill Date'), col('bill_type', 'Type'), col('visit', 'OP / IP'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('doctor', 'Doctor'), col('referred_by', 'Referred By'),
          col('billed_by', 'Billed By'), col('category', 'Category'), money('gross', 'Gross'), money('discount', 'Discount'), money('total', 'Net'), money('paid', 'Paid'), money('covered', 'Payer'), money('free', 'Free'), money('balance', 'Balance'), col('status', 'Status')],
        rows, total: ['gross', 'discount', 'total', 'paid', 'covered', 'free', 'balance'] };
    } },

  /* claims sent to a payer and not yet received in full */
  { id: 'list_payer_open', group: 'Finance', title: 'Payer claims not yet received — bill, patient, payer', perm: [V, F], hidden: true, filters: ['range'],
    run: (q) => {
      const x = q.x || {}, w = ["s.status IN ('open','partially_settled')", "s.mode NOT IN ('free','due')", 'date(s.created_at) BETWEEN ? AND ?'], args = [q.from, q.to];
      if (x.payer) { w.push('s.mode=?'); args.push(x.payer); }
      const rows = all(`SELECT date(s.created_at) d, s.settlement_no, b.id _bill_id, b.bill_no, p.id _patient_id, p.uhid, p.name patient, s.mode payer_type, coalesce(s.payer_name,'') payer_name, coalesce(s.reference,'') reference,
          s.amount, s.settled_amount received, round(s.amount - s.settled_amount - s.written_off - s.transferred_to_patient,2) outstanding
        FROM bill_settlements s JOIN bills b ON b.id=s.bill_id JOIN patients p ON p.id=s.patient_id WHERE ${w.join(' AND ')} ORDER BY s.created_at, s.id`, ...args).filter((r) => r.outstanding > 0.005);
      return { subtitle: 'Claims and credit sent to a payer that are still to be received, by the day they were raised.',
        kpis: [kpi('Claims', rows.length, 'number'), kpi('Claimed', sum(rows, 'amount')), kpi('Received', sum(rows, 'received')), kpi('Outstanding', sum(rows, 'outstanding'))],
        columns: [date('d', 'Raised On'), col('settlement_no', 'Ref'), col('bill_no', 'Bill No'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('payer_type', 'Type'), col('payer_name', 'Payer'), col('reference', 'Pre-auth / ref'),
          money('amount', 'Claimed'), money('received', 'Received'), money('outstanding', 'Outstanding')],
        rows, total: ['amount', 'received', 'outstanding'] };
    } },

  /* money received: patient receipts and refunds, and money from payers */
  { id: 'list_money', group: 'Reception', title: 'Money received — receipt by receipt', perm: [V, F, R, P], hidden: true, filters: ['range', 'mode', 'category', 'doctor', 'segment', 'cashier'],
    run: (q, user) => {
      const x = narrowed(q, user), w = ['p.cancelled=0', 'p.pay_date BETWEEN ? AND ?'], args = [q.from, q.to];
      const modes = csv(x.modes);
      if (x.desk === 'pharmacy' || x.desk === 'reception') w.push(`${receiptDeskSql()}='${x.desk}'`);
      if (x.billed) w.push('p.bill_id IS NOT NULL');
      if (q.mode) { w.push('p.mode=?'); args.push(q.mode); }
      if (modes.length) { w.push(`p.mode IN (${modes.map(() => '?').join(',')})`); args.push(...modes); }
      if (q.category) { w.push('b.payer_type=?'); args.push(q.category); }
      if (q.doctor_id) { w.push('e.doctor_id=?'); args.push(q.doctor_id); }
      if (q.segment) { w.push('EXISTS (SELECT 1 FROM bill_items bi WHERE bi.bill_id=b.id AND bi.revenue_head=?)'); args.push(q.segment); }
      if (q.user_id) { w.push('p.received_by=?'); args.push(q.user_id); }
      let rows = all(`SELECT p.pay_date d, p.id _receipt_id, p.receipt_no, b.id _bill_id, b.bill_no, ${VISIT} visit, pt.id _patient_id, pt.uhid, pt.name patient,
          CASE WHEN p.amount<0 THEN 'Refund' ELSE 'Patient receipt' END kind, p.mode raw_mode, coalesce(p.transaction_id, p.reference) ref, p.amount, u.name collected_by
        FROM payments p LEFT JOIN bills b ON b.id=p.bill_id LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN patients pt ON pt.id=p.patient_id LEFT JOIN users u ON u.id=p.received_by
        WHERE ${w.join(' AND ')} ORDER BY p.pay_date, p.id LIMIT 8000`, ...args);
      // money from insurers and schemes is collection too (as on the collection summaries); it has no patient-side filters
      if (x.source === 'payers' && x.desk !== 'pharmacy' && !q.mode && !q.category && !q.doctor_id && !q.segment && !q.user_id) {
        rows = rows.concat(all(`SELECT r.received_on d, r.receipt_no, b.id _bill_id, b.bill_no, ${VISIT} visit, pt.id _patient_id, pt.uhid, pt.name patient, 'Payer receipt · ' || coalesce(s.payer_name, s.mode) kind,
            r.mode raw_mode, r.reference ref, r.amount, '' collected_by
          FROM settlement_receipts r JOIN bill_settlements s ON s.id=r.settlement_id JOIN bills b ON b.id=s.bill_id LEFT JOIN encounters e ON e.id=b.encounter_id JOIN patients pt ON pt.id=s.patient_id
          WHERE r.received_on BETWEEN ? AND ? ${x.desk === 'reception' ? "AND b.bill_type<>'PHARM'" : ''} ${modes.length ? `AND r.mode IN (${modes.map(() => '?').join(',')})` : ''} ORDER BY r.received_on, r.id`, q.from, q.to, ...modes));
      }
      // a refund paid back by UPI or card leaves the bank, as the books post it: it is counted under Bank
      const group = (r) => { const g = M.MODE_GROUP[r.raw_mode] || 'other'; return r.amount < 0 && r.kind === 'Refund' && ['upi', 'card'].includes(g) ? 'bank' : g; };
      rows = rows.map((r) => ({ ...r, grp: group(r), mode: MODE[r.raw_mode] || r.raw_mode, received: r.amount > 0 ? r2(r.amount) : 0, refunded: r.amount < 0 ? r2(-r.amount) : 0, net: r2(r.amount) }));
      if (M.MODE_GROUPS.includes(x.mode_group)) rows = rows.filter((r) => r.grp === x.mode_group);
      if (x.refunds) rows = rows.filter((r) => r.amount < 0);
      rows.sort((a, b) => String(a.d).localeCompare(String(b.d)));
      return { subtitle: `Money by receipt date. Cancelled receipts are left out${x.mode_group ? '; a refund paid back by UPI or card is counted under Bank, as in the books' : ''}.`,
        kpis: [kpi('Receipts', rows.length, 'number'), kpi('Received', sum(rows, 'received')), kpi('Refunded', sum(rows, 'refunded')), kpi('Net', sum(rows, 'net'))],
        columns: [date('d', 'Paid Date'), col('receipt_no', 'Receipt No'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('bill_no', 'Bill No'), col('visit', 'OP / IP'), col('kind', 'Type'), col('mode', 'Payment Type'),
          col('ref', 'Reference'), money('received', 'Received'), money('refunded', 'Refunded'), money('net', 'Net'), col('collected_by', 'Created By')],
        rows, total: ['received', 'refunded', 'net'] };
    } },

  /* every medicine line sold or issued */
  { id: 'list_pharmacy_lines', group: 'Pharmacy', title: 'Pharmacy sale lines — bill, patient, doctor, item', perm: [P, V, F], hidden: true, filters: ['range'],
    run: (q) => {
      const x = q.x || {}, w = ["bi.revenue_head='PHARMACY'", "b.status<>'cancelled'", 'date(coalesce(bi.created_at, b.created_at)) BETWEEN ? AND ?'], args = [q.from, q.to];
      const eq = (v, sql) => { if (v !== undefined && v !== '') { w.push(`${sql}=?`); args.push(v); } };
      if (+x.medicine_id) { w.push('m.id=?'); args.push(+x.medicine_id); }
      eq(x.medicine, 'coalesce(m.name, bi.description)'); eq(x.generic, "coalesce(m.generic,'—')"); eq(x.brand, "coalesce(m.brand,'—')");
      eq(x.department, "coalesce((SELECT d0.name FROM encounters e0 JOIN departments d0 ON d0.id=e0.department_id WHERE e0.id=b.encounter_id),'—')");
      eq(x.patient, "p.name || ' · ' || p.uhid"); eq(x.uhid, 'p.uhid'); eq(x.bill_type, 'b.bill_type');
      if (x.refund === '1') w.push("bi.category='refund'"); else if (x.refund === '0') w.push("bi.category<>'refund'");
      const rows = all(`SELECT date(coalesce(bi.created_at, b.created_at)) d, b.id _bill_id, b.bill_no, b.bill_type, p.id _patient_id, p.uhid, p.name patient, coalesce(du.name,'') doctor,
          coalesce(m.name, bi.description) item, m.generic, mb.batch_no, mb.expiry, bi.qty, bi.rate, bi.amount, coalesce(cu.name,'') billed_by
        FROM bill_items bi JOIN bills b ON b.id=bi.bill_id JOIN patients p ON p.id=b.patient_id LEFT JOIN medicine_batches mb ON mb.id=bi.batch_id LEFT JOIN medicines m ON m.id=mb.medicine_id
          LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN users du ON du.id=coalesce(b.doctor_id,e.doctor_id) LEFT JOIN users cu ON cu.id=coalesce(bi.created_by, b.created_by)
        WHERE ${w.join(' AND ')} ORDER BY bi.id LIMIT 8000`, ...args);
      return { subtitle: 'Medicine lines by the date of the line. A return is a line with a minus amount.',
        kpis: [kpi('Lines', rows.length, 'number'), kpi('Bills', new Set(rows.map((r) => r._bill_id)).size, 'number'), kpi('Net amount', sum(rows, 'amount'))],
        columns: [date('d', 'Date'), col('bill_no', 'Bill No'), col('bill_type', 'Type'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('doctor', 'Doctor'), col('item', 'Item'), col('generic', 'Generic'),
          col('batch_no', 'Batch'), date('expiry', 'Expiry'), num('qty', 'Qty'), money('rate', 'Rate'), money('amount', 'Amount'), col('billed_by', 'Billed By')],
        rows, total: ['qty', 'amount'] };
    } },

  /* the history of a medicine: every movement of its stock */
  { id: 'list_stock_moves', group: 'Pharmacy', title: 'Stock movements — the history of a medicine', perm: [P, V, F], hidden: true, filters: ['range'],
    run: (q) => {
      const x = q.x || {}, w = ['date(sm.created_at) BETWEEN ? AND ?'], args = [q.from, q.to];
      if (+x.medicine_id) { w.push('sm.medicine_id=?'); args.push(+x.medicine_id); }
      else if (x.medicine) { w.push('m.name=?'); args.push(x.medicine); }
      else return { columns: [], rows: [], note: 'Open this list from a medicine on a stock report.' };
      if (x.store) { w.push('sm.location=?'); args.push(x.store); }
      if (x.batch) { w.push('b.batch_no=?'); args.push(x.batch); }
      const rows = all(`SELECT sm.created_at at, m.name, b.batch_no, b.expiry, sm.location, sm.move_type, sm.qty, sm.balance_after, coalesce(sm.ref_type,'') || CASE WHEN sm.ref_id IS NULL THEN '' ELSE ' #' || sm.ref_id END source,
          sm.reason, u.name by_name FROM stock_moves sm JOIN medicines m ON m.id=sm.medicine_id LEFT JOIN medicine_batches b ON b.id=sm.batch_id LEFT JOIN users u ON u.id=sm.created_by
        WHERE ${w.join(' AND ')} ORDER BY sm.id DESC LIMIT 5000`, ...args);
      return { subtitle: 'Newest first. A plus is stock coming in (purchase, transfer in, return), a minus is stock going out.',
        kpis: [kpi('Movements', rows.length, 'number'), kpi('In', sum(rows.filter((r) => r.qty > 0), 'qty'), 'number'), kpi('Out', -sum(rows.filter((r) => r.qty < 0), 'qty'), 'number')],
        columns: [col('at', 'When', 'datetime'), col('name', 'Medicine'), col('batch_no', 'Batch'), date('expiry', 'Expiry'), col('location', 'Store'), col('move_type', 'Movement'), num('qty', 'Qty change'),
          num('balance_after', 'Balance after'), col('source', 'Source'), col('reason', 'Reason'), col('by_name', 'By')], rows };
    } },

  /* the postings behind a figure of the books */
  { id: 'list_journal', group: 'Finance', title: 'Postings — the lines behind a figure of the books', perm: [F, V], hidden: true, filters: ['range', 'segment', 'account'],
    run: (q, user) => {
      const x = q.x || {}, w = ['v.voucher_date BETWEEN ? AND ?'], args = [q.from, q.to];
      // the whole of the books is for the accounts logins; a management login opens only what is behind an income or expense figure
      if (!can(user, F) && !['expense', 'income'].includes(x.type)) return { columns: [], rows: [], note: 'Open this list from an expense or income figure on a report.' };
      if (x.type === 'expense' || x.type === 'income') w.push(`a.type='${x.type}'`);
      if (q.account_id) { w.push('l.account_id=?'); args.push(q.account_id); }
      if (q.segment) { w.push('l.segment=?'); args.push(q.segment); }
      const g = x.group ? M.EXPENSE_GROUPS.find(([label]) => label === x.group) : null;
      if (g) {
        const known = M.EXPENSE_GROUPS.flatMap(([, k]) => k), marks = (l) => l.map(() => '?').join(',');
        // the last group also takes every expense account no group names
        if (g[0] === 'Miscellaneous') { w.push(`(a.system_key IN (${marks(g[1])}) OR a.system_key IS NULL OR a.system_key NOT IN (${marks(known)}))`); args.push(...g[1], ...known); }
        else { w.push(`a.system_key IN (${marks(g[1])})`); args.push(...g[1]); }
      }
      // a line of the cash flow statement: the cash and bank side of the vouchers the statement filed under it
      if (x.flow) { const trace = {}; cashFlow(q.from, q.to, trace); w.push(`v.id IN (${(trace[x.flow] || []).map((n) => +n).join(',') || 0})`); w.push("a.subtype IN ('cash','bank','clearing')"); }
      if (x.expense_no) { w.push("v.source IN ('expense','expense_payment') AND v.source_id=(SELECT id FROM expenses WHERE voucher_no=?)"); args.push(x.expense_no); }
      const rows = all(`SELECT v.voucher_date d, v.id _voucher_id, v.voucher_no, a.code, a.name account, coalesce(l.memo, v.narration) narration, coalesce(l.segment,'') segment, l.debit, l.credit, round(l.debit-l.credit,2) amount
        FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN accounts a ON a.id=l.account_id WHERE ${w.join(' AND ')} ORDER BY v.voucher_date, v.id, l.id LIMIT 8000`, ...args);
      return { subtitle: 'Posted lines of the books. Amount = debit less credit.',
        kpis: [kpi('Lines', rows.length, 'number'), kpi('Debit', sum(rows, 'debit')), kpi('Credit', sum(rows, 'credit')), kpi('Debit less credit', sum(rows, 'amount'))],
        columns: [date('d', 'Date'), col('voucher_no', 'Voucher'), col('code', 'Code'), col('account', 'Account'), col('narration', 'Narration'), col('segment', 'Department'), money('debit', 'Debit'), money('credit', 'Credit'), money('amount', 'Amount')],
        rows, total: ['debit', 'credit', 'amount'] };
    } },

  /* the prescriptions a doctor wrote */
  { id: 'list_prescriptions', group: 'Pharmacy', title: 'Prescriptions — patient, doctor, medicine, issued', perm: [P, V, F], hidden: true, filters: ['range', 'doctor'],
    run: (q) => {
      const x = q.x || {}, w = ['date(r.created_at) BETWEEN ? AND ?'], args = [q.from, q.to];
      if (x.no_doctor) w.push('r.doctor_id IS NULL'); else if (q.doctor_id) { w.push('r.doctor_id=?'); args.push(q.doctor_id); }
      const rows = all(`SELECT date(r.created_at) d, p.id _patient_id, p.uhid, p.name patient, e.encounter_no, coalesce(u.name,'—') doctor, i.drug, i.qty, i.dispensed_qty, CASE WHEN i.dispensed_qty >= i.qty THEN 'Issued' WHEN i.dispensed_qty > 0 THEN 'Part issued' ELSE 'Not issued' END state
        FROM prescriptions r JOIN prescription_items i ON i.prescription_id=r.id JOIN patients p ON p.id=r.patient_id LEFT JOIN encounters e ON e.id=r.encounter_id LEFT JOIN users u ON u.id=r.doctor_id
        WHERE ${w.join(' AND ')} ORDER BY r.id DESC, i.id LIMIT 8000`, ...args);
      return { kpis: [kpi('Medicine lines', rows.length, 'number'), kpi('Issued in full', rows.filter((r) => r.state === 'Issued').length, 'number')],
        columns: [date('d', 'Date'), col('uhid', 'Patient Id'), col('patient', 'Patient Name'), col('encounter_no', 'Visit'), col('doctor', 'Doctor'), col('drug', 'Medicine'), num('qty', 'Prescribed'), num('dispensed_qty', 'Issued'), col('state', 'State')], rows };
    } },
];

/** The words for what a list was narrowed to (`q.x`), printed with the other filters. */
export function narrowedText(x = {}) {
  const parts = [], say = (k, label, map) => { if (x[k] !== undefined && x[k] !== '') parts.push(`${label}: ${map ? map[x[k]] || x[k] : x[k]}`); };
  say('segs', 'Department'); say('cat', 'Patient category'); say('care', 'Care type', { OP: 'OP', IP: 'IP', ER: 'ER' }); say('department', 'Department'); say('bill_type', 'Bill type');
  say('desk', 'Desk', { pharmacy: 'Pharmacy', reception: 'Reception' }); say('mode_group', 'Payment type', { cash: 'Cash', upi: 'UPI', card: 'Card', bank: 'Bank', other: 'Other' });
  say('modes', 'Payment type'); say('kind', 'Visit', { IP: 'In-patients', NOTIP: 'OP and ER patients' }); say('medicine', 'Medicine'); say('generic', 'Generic'); say('brand', 'Brand');
  say('patient', 'Patient'); say('uhid', 'Patient id'); say('store', 'Store'); say('batch', 'Batch'); say('group', 'Expense group'); say('flow', 'Cash flow line'); say('expense_no', 'Expense voucher');
  say('doctor', 'Doctor'); say('category', 'Category'); say('ward', 'Ward'); say('staff', 'Staff'); say('supplier', 'Supplier'); say('grn_no', 'GRN'); say('head', 'Head');
  say('visit_type', 'Visit type', { new: 'New', followup: 'Follow-up' }); say('pay', 'Payment', { paid: 'Paid', free: 'Free' }); say('payer', 'Payer'); say('payer_not', 'Payer other than');
  say('type', 'Postings', { expense: 'Expenses', income: 'Income' });
  if (+x.doctor_id) parts.push(`Doctor: ${one('SELECT name FROM users WHERE id=?', +x.doctor_id) || x.doctor_id}`);
  if (+x.staff_id) parts.push(`Staff: ${one('SELECT name FROM users WHERE id=?', +x.staff_id) || x.staff_id}`);
  if (x.open) parts.push('Not paid in full');
  if (x.billed) parts.push('Money against bills');
  if (x.no_doctor) parts.push('Doctor: none on the bill');
  if (x.refunds) parts.push('Refunds only');
  if (x.refund === '1') parts.push('Returns only'); else if (x.refund === '0') parts.push('Without returns');
  if (x.status === 'cancelled') parts.push('Cancelled bills');
  if (x.due) parts.push('With a balance');
  if (x.source === 'payers') parts.push('With money received from insurers and other payers');
  if (x.bills_only) parts.push('Postings of bills only');
  if (x.any) parts.push('With admissions asked for and not yet given a bed');
  if (+x.medicine_id) parts.push(`Medicine: ${one('SELECT name FROM medicines WHERE id=?', +x.medicine_id) || x.medicine_id}`);
  if (+x.referral_id) parts.push(`Referred by: ${one('SELECT name FROM referral_sources WHERE id=?', +x.referral_id) || x.referral_id}`);
  return parts;
}
