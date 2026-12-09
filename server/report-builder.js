/**
 * Report builder — reports put together on a screen, without code (Administration › Report Builder), by an administrator
 * or by a login the administrator has given the right to build (`report_builder.write`).
 *
 * A built report is a choice from what is written in this file and nothing else: one data set (a fixed reading of the
 * database), some of its columns, conditions on its fields, the filters its reader is offered, an optional grouping with
 * sums, an order and a length. Nothing a person types ever reaches SQL — the readings below are fixed text with `?` for
 * the period and the filters, and the choices are applied to the lines here, in JavaScript.
 *
 * A built report is run by runReport() like every other report (server/reports.js), so the one report sheet draws,
 * prints and exports it, its print carries the filters chosen, and its lines open what they name with the rights of the
 * login. A line of a summary opens the same report as a list, narrowed to that line (`x_flat`, `x_ga`, `x_gb`).
 *
 * A data set belongs to a desk — reception, laboratory, pharmacy or accounts: the reception data sets never read a pharmacy
 * bill and the pharmacy data sets never read a reception bill, so a built report cannot show a desk what its own reports
 * would not. Who may open a built report is the right of its data set, or a narrower circle its builder picks (RIGHTS).
 * A login builds only from the data sets it may itself read (mayBuildFrom): the right to build shows nobody anything new.
 */
import { all, get } from './db.js';
import { fail, REQUESTED_BY_SQL } from './lib.js';
import { can } from './auth.js';
import { chargeLines, SERVICE_CATEGORIES } from './report-mgm.js';
import { pharmacySaleLines } from './report-defs.js';
import { tagReceiptRows, MODE_LABEL } from './payments.js';
import { receiptDeskSql } from './receipt-desk.js';
import { refundAnalysis } from './metrics.js';

const r2 = (v) => Math.round((+v || 0) * 100) / 100;
const text = (v) => (v === null || v === undefined ? '' : String(v)).trim();
/**
 * A code kept in a table, in the words a reader knows: a payment mode or a payer by its name (MODE_LABEL of payments.js),
 * the few codes that are short forms by theirs, anything else with spaces and a capital ("services_pending" → "Services
 * pending"). A list of codes ("cash,upi") is worded one by one; words already written stay as they are.
 */
const CODE_WORDS = { followup: 'Follow-up', in_consult: 'In consultation', lama: 'LAMA', dama: 'DAMA', daycare: 'Day care', grn: 'GRN', cogs: 'Cost of goods sold', stat: 'STAT',
  adjust: 'Adjustment', writeoff: 'Write-off', partially_received: 'Part received', partially_settled: 'Part received' };
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : '');
const word = (s) => own(MODE_LABEL, s) || own(CODE_WORDS, s) || s[0].toUpperCase() + s.slice(1).replace(/_/g, ' ');
const words = (v) => text(v).split(',').map((s) => s.trim()).filter(Boolean).map(word).join(', ');
const T = (key, label, more = {}) => ({ key, label, type: 'text', ...more });
/** A text field that holds a code (a stage, a status, a payer, a payment mode): the report shows it in words, see words(). */
const C = (key, label, more = {}) => ({ key, label, type: 'text', code: true, ...more });
const M = (key, label, more = {}) => ({ key, label, type: 'money', ...more });
const N = (key, label, more = {}) => ({ key, label, type: 'number', ...more });
const D = (key, label, more = {}) => ({ key, label, type: 'date', ...more });
const DT = (key, label, more = {}) => ({ key, label, type: 'datetime', ...more });

/** The filter boxes of the report centre a data set can offer its reader: label, and the keys runReport() reads. */
export const FILTERS = {
  doctor: ['Doctor', ['doctor_id']], biller: ["User's name (who billed)", ['user_id']], cashier: ['Cashier (who received)', ['user_id']],
  encounter_type: ['Encounter type — OP or IP', ['encounter_type']], category: ['Patient category', ['category']], mode: ['Payment mode', ['mode']],
  patient: ['Patient name or id', ['patient']], store: ['Store', ['store']], svc_category: ['Category of service', ['svc_category']], referral: ['Referral doctor', ['referral_id']],
  medicine: ['Medicine or generic name', ['medicine']], manufacturer: ['Manufacturer', ['manufacturer']], account: ['Account of the books', ['account_id']],
};
/** Who may open a built report: the right of its data set, or one of the narrower circles. */
export const RIGHTS = { 'reports.reception': 'Logins with reception reports', 'reports.lab': 'Logins with laboratory reports', 'reports.imaging': 'Logins with scan reports', 'reports.pharmacy': 'Logins with pharmacy reports',
  'reports.view': 'Logins with the report centre (management)', 'finance.view': 'Logins with accounts', 'admin.view': 'Administrators only' };
const NARROWER = ['reports.view', 'finance.view', 'admin.view'];
/** The circles a report of a data set may be given to: its own right first. The books are not for the management circle: accounts or administrators only. */
export const rightsOf = (ds) => [...new Set([ds.perm, ...(ds.narrower || NARROWER)])];
/** A login builds from a data set only when it may itself read it — it holds the right of the data set or one of its narrower circles. */
export const mayBuildFrom = (user, dataset) => { const ds = DATASETS[String(dataset || '')]; return !!ds && rightsOf(ds).some((p) => can(user, p)); };
/** Building a report: an administrator, or a login given the right to build (Users & Roles › Finance & reports). */
export const mayBuild = (user) => can(user, 'report_builder.write') || can(user, 'admin.write');

/* ------------------------------------------------------------- values a condition can choose from */
const names = (sql) => () => all(sql).map((r) => r.v).filter(Boolean);
// a doctor is a login of the doctor role, or anyone a visit, a stay or a bill names as its doctor; a user is any login, also one since switched off
const DOCTORS = names("SELECT DISTINCT name v FROM users WHERE role='doctor' OR id IN (SELECT doctor_id FROM encounters WHERE doctor_id IS NOT NULL) OR id IN (SELECT consultant_id FROM admissions WHERE consultant_id IS NOT NULL) OR id IN (SELECT doctor_id FROM bills WHERE doctor_id IS NOT NULL) ORDER BY name");
const USERS = names('SELECT DISTINCT name v FROM users ORDER BY name');
const DEPARTMENTS = names('SELECT name v FROM departments ORDER BY name');
const WARDS = names('SELECT name v FROM wards ORDER BY name');
/** The values a column holds today (fixed table and column names — never a typed one). */
const held = (table, col, more = '') => names(`SELECT DISTINCT ${col} v FROM ${table} WHERE coalesce(${col},'')<>'' ${more} ORDER BY 1`);
const STORES = held('medicine_batches', 'location');
const BILL_TYPES = held('bills', 'bill_type', "AND bill_type<>'PHARM'");
const GENDERS = held('patients', 'gender');
const PAYER = ['self', 'insurance', 'aarogyasri', 'corporate', 'credit', 'trust', 'free'];
const MODES = ['cash', 'upi', 'debit_card', 'credit_card', 'bank_transfer', 'cheque'];
const SUPPLIERS = names('SELECT name v FROM suppliers ORDER BY name');
const ACCOUNTS = names('SELECT name v FROM accounts WHERE is_group=0 ORDER BY name');
const VISIT_OF_BILL = "CASE WHEN b.bill_type='IP' OR e.kind='IP' THEN 'IP' ELSE 'OP' END";
const VISIT_OF_ORDER = "CASE WHEN e.kind='IP' THEN 'IP' ELSE 'OP' END";
/** Where a lab test stands, in the order it happens. Results typed and not yet released are not a report. */
const LAB_STAGES = ['Waiting for payment', 'Ordered', 'Sample taken', 'In progress', 'Results typed (not released)', 'Released'];
const SCAN_STAGES = ['Waiting for payment', 'Ordered', 'Booked', 'In progress', 'Report saved (not released)', 'Released'];
/** A lab report is read outside the lab only once it is released: verified or completed (a part result is not a report). */
const RELEASED = "o.status IN ('verified','completed')";
const RELEASED_AT = 'coalesce(o.verified_at, o.completed_at)';
const and = (w) => w.map((c) => `AND ${c}`).join(' ');
const likePatient = (w, a, q, name = 'p.name', id = 'p.uhid') => { if (q.patient) { w.push(`(${name} LIKE ? OR ${id} LIKE ?)`); a.push(`%${q.patient}%`, `%${q.patient}%`); } };
const likeMedicine = (w, a, q, m = 'm') => {
  if (q.medicine) { w.push(`(${m}.name LIKE ? OR ${m}.generic LIKE ? OR ${m}.code LIKE ?)`); a.push(`%${q.medicine}%`, `%${q.medicine}%`, `%${q.medicine}%`); }
  if (q.manufacturer) { w.push(`${m}.manufacturer LIKE ?`); a.push(`%${q.manufacturer}%`); }
};

/* A bill and a receipt are read the same way by the reception desks and by accounts; accounts reads every desk, with the desk named. */
function billRows(q, everyDesk) {
  const w = [], a = [q.from, q.to];
  if (q.doctor_id) { w.push('coalesce(b.doctor_id, e.doctor_id)=?'); a.push(q.doctor_id); }
  if (q.user_id) { w.push('b.created_by=?'); a.push(q.user_id); }
  if (q.encounter_type) { w.push(`${VISIT_OF_BILL}=?`); a.push(q.encounter_type); }
  if (q.category) { w.push("coalesce(b.payer_type,'self')=?"); a.push(q.category); }
  likePatient(w, a, q);
  return all(`SELECT b.id _bill_id, p.id _patient_id, b.bill_date, b.created_at, substr(b.bill_date,1,7) month, b.bill_no, b.bill_type, CASE WHEN b.bill_type='PHARM' THEN 'Pharmacy' ELSE 'Reception' END desk, ${VISIT_OF_BILL} visit,
      p.uhid, p.name patient, coalesce(p.mobile,'') mobile,
      coalesce(b.payer_type,'self') category, coalesce(d.name,'') doctor, coalesce(dp.name,'') department, coalesce(u.name,'') billed_by, round(b.total + b.discount,2) gross, b.discount, b.total, b.paid,
      b.covered_amount covered, b.waived_amount free, b.balance, b.status, coalesce(b.discount_reason,'') discount_reason,
      coalesce((SELECT group_concat(DISTINCT x.mode) FROM payments x WHERE x.bill_id=b.id AND x.cancelled=0 AND x.amount>0),'') modes
    FROM bills b JOIN patients p ON p.id=b.patient_id LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN users d ON d.id=coalesce(b.doctor_id, e.doctor_id)
      LEFT JOIN departments dp ON dp.id=coalesce(e.department_id, d.department_id) LEFT JOIN users u ON u.id=b.created_by
    WHERE ${everyDesk ? '1=1' : "b.bill_type<>'PHARM'"} AND b.status<>'cancelled' AND b.bill_date BETWEEN ? AND ? ${and(w)} ORDER BY b.id`, ...a);
}
function receiptRows(q, everyDesk) {
  const w = [], a = [q.from, q.to];
  if (q.user_id) { w.push('pm.received_by=?'); a.push(q.user_id); }
  if (q.mode) { w.push('pm.mode=?'); a.push(q.mode); }
  if (q.encounter_type) { w.push(`${VISIT_OF_BILL}=?`); a.push(q.encounter_type); }
  likePatient(w, a, q);
  const desk = receiptDeskSql('pm', 'b');
  const rows = all(`SELECT pm.id, pm.bill_id, pm.id _receipt_id, b.id _bill_id, p.id _patient_id, pm.pay_date, pm.created_at, substr(pm.pay_date,1,7) month, pm.receipt_no, b.bill_no, b.bill_type,
      CASE WHEN ${desk}='pharmacy' THEN 'Pharmacy' ELSE 'Reception' END desk, ${VISIT_OF_BILL} visit,
      p.uhid, p.name patient, pm.mode, coalesce(pm.transaction_id, pm.reference, '') reference, pm.amount, coalesce(u.name,'') received_by, coalesce(c.name,'') counter
    FROM payments pm JOIN bills b ON b.id=pm.bill_id JOIN patients p ON p.id=pm.patient_id LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN users u ON u.id=pm.received_by LEFT JOIN counters c ON c.id=pm.counter_id
    WHERE pm.cancelled=0 AND ${everyDesk ? '1=1' : `${desk}='reception'`} AND pm.pay_date BETWEEN ? AND ? ${and(w)} ORDER BY pm.id`, ...a);
  const KIND = { advance: 'Advance', payment: 'Payment', refund: 'Refund' };
  return tagReceiptRows(rows).map((r) => ({ ...r, kind: KIND[r.kind] || 'Payment' }));
}
const BILL_FIELDS = (types) => [D('bill_date', 'Bill date'), DT('created_at', 'Billed at'), T('month', 'Month'), T('bill_no', 'Bill no'), T('bill_type', 'Bill type', { values: types }),
  T('visit', 'OP / IP', { values: ['OP', 'IP'] }), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('mobile', 'Mobile'), C('category', 'Patient category', { values: PAYER }), T('doctor', 'Doctor', { values: DOCTORS }),
  T('department', 'Department', { values: DEPARTMENTS }), T('billed_by', 'Billed by', { values: USERS }), M('gross', 'Gross'), M('discount', 'Discount'), M('total', 'Net'), M('paid', 'Paid'), M('covered', 'Payer'),
  M('free', 'Free'), M('balance', 'Due'), C('status', 'Status', { values: held('bills', 'status', "AND status<>'cancelled'") }), T('discount_reason', 'Discount reason'), C('modes', 'Paid by')];
const RECEIPT_FIELDS = (types) => [D('pay_date', 'Paid date'), DT('created_at', 'Received at'), T('month', 'Month'), T('receipt_no', 'Receipt no'), T('bill_no', 'Bill no'), T('bill_type', 'Bill type', { values: types }),
  T('visit', 'OP / IP', { values: ['OP', 'IP'] }), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('kind', 'Receipt type', { values: ['Advance', 'Payment', 'Refund'] }), C('mode', 'Payment mode', { values: MODES }),
  T('reference', 'Reference'), M('amount', 'Amount'), T('received_by', 'Received by', { values: USERS }), T('counter', 'Counter')];
const DESK = T('desk', 'Desk', { values: ['Reception', 'Pharmacy'] });
/** The books are read by accounts and by administrators, never by the management circle of the report centre. */
const BOOKS = { desk: 'Accounts', perm: 'finance.view', narrower: ['admin.view'] };

/* ------------------------------------------------------------- the data sets */

const DATASETS = {
  visits: {
    desk: 'Reception', label: 'Visits', unit: 'Visits', perm: 'reports.reception', period: 'by visit date',
    hint: 'One line a visit: every OP, emergency and in-patient registration of the period. Cancelled registrations are left out.',
    filters: ['doctor', 'patient'], defaults: ['visit_date', 'encounter_no', 'uhid', 'patient', 'kind', 'doctor', 'department', 'category', 'payment_status'],
    fields: [D('visit_date', 'Visit date'), T('month', 'Month'), T('encounter_no', 'Visit no'), T('token', 'Token'), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('gender', 'Gender', { values: GENDERS }),
      N('age', 'Age', { sum: false }), T('mobile', 'Mobile'), T('city', 'City / village'), T('kind', 'Visit kind', { values: held('encounters', 'kind') }), C('visit_type', 'New or follow-up', { values: held('encounters', 'visit_type') }),
      T('doctor', 'Doctor', { values: DOCTORS }), T('department', 'Department', { values: DEPARTMENTS }), C('category', 'Patient category', { values: PAYER }),
      C('payment_status', 'Payment of the visit', { values: held('encounters', 'payment_status') }), C('stage', 'Stage', { values: held('encounters', 'stage', "AND stage<>'cancelled'") }), T('registered_by', 'Registered by', { values: USERS }),
      M('billed', 'Billed on the visit'), M('paid', 'Paid on the visit')],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.doctor_id) { w.push('e.doctor_id=?'); a.push(q.doctor_id); }
      likePatient(w, a, q);
      return all(`SELECT p.id _patient_id, e.visit_date, substr(e.visit_date,1,7) month, e.encounter_no, coalesce(e.token_prefix,'') || coalesce(e.token_no,'') token, p.uhid, p.name patient,
          coalesce(p.gender,'') gender, p.age_years age, coalesce(p.mobile,'') mobile, coalesce(p.city,'') city, e.kind, coalesce(e.visit_type,'') visit_type, coalesce(u.name,'') doctor, coalesce(dp.name,'') department,
          CASE WHEN e.payment_status IN ('free','waived') THEN 'Free' ELSE coalesce(p.payer_type,'self') END category, coalesce(e.payment_status,'') payment_status, coalesce(e.stage,'') stage, coalesce(cu.name,'') registered_by,
          (SELECT round(coalesce(sum(b.total),0),2) FROM bills b WHERE b.encounter_id=e.id AND b.status<>'cancelled' AND b.bill_type<>'PHARM') billed,
          (SELECT round(coalesce(sum(b.paid),0),2) FROM bills b WHERE b.encounter_id=e.id AND b.status<>'cancelled' AND b.bill_type<>'PHARM') paid
        FROM encounters e JOIN patients p ON p.id=e.patient_id LEFT JOIN users u ON u.id=e.doctor_id LEFT JOIN departments dp ON dp.id=e.department_id LEFT JOIN users cu ON cu.id=e.created_by
        WHERE e.visit_date BETWEEN ? AND ? AND e.stage<>'cancelled' ${and(w)} ORDER BY e.id`, ...a);
    },
  },

  patients: {
    desk: 'Reception', label: 'Patients registered', unit: 'Patients', perm: 'reports.reception', period: 'by the day of registration',
    hint: 'One line a patient registered in the period, with where they come from and who referred them.',
    filters: ['patient'], defaults: ['registered_on', 'uhid', 'patient', 'gender', 'age', 'mobile', 'city', 'category'],
    fields: [D('registered_on', 'Registered on'), T('month', 'Month'), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('gender', 'Gender', { values: GENDERS }), N('age', 'Age', { sum: false }),
      T('mobile', 'Mobile'), T('city', 'City / village'), T('district', 'District'), T('state', 'State'), T('blood_group', 'Blood group'), C('category', 'Patient category', { values: PAYER }),
      T('referral_doctor', 'Referred by (doctor)'), T('referral_hospital', 'Referred by (hospital)'), T('registered_by', 'Registered by', { values: USERS }), N('visits', 'Visits so far')],
    rows(q) {
      const w = [], a = [q.from, q.to];
      likePatient(w, a, q);
      return all(`SELECT p.id _patient_id, date(p.created_at) registered_on, substr(p.created_at,1,7) month, p.uhid, p.name patient, coalesce(p.gender,'') gender, p.age_years age, coalesce(p.mobile,'') mobile,
          coalesce(p.city,'') city, coalesce(p.district,'') district, coalesce(p.state,'') state, coalesce(p.blood_group,'') blood_group, coalesce(p.payer_type,'self') category,
          coalesce(rd.name,'') referral_doctor, coalesce(rh.name,'') referral_hospital, coalesce(u.name,'') registered_by,
          (SELECT count(*) FROM encounters e WHERE e.patient_id=p.id AND e.stage<>'cancelled') visits
        FROM patients p LEFT JOIN referral_sources rd ON rd.id=p.referral_doctor_id LEFT JOIN referral_sources rh ON rh.id=p.referral_hospital_id LEFT JOIN users u ON u.id=p.created_by
        WHERE p.merged_into IS NULL AND date(p.created_at) BETWEEN ? AND ? ${and(w)} ORDER BY p.id`, ...a);
    },
  },

  admissions: {
    desk: 'Reception', label: 'In-patient stays', unit: 'Stays', perm: 'reports.reception', period: 'by the day of admission',
    hint: 'One line a stay admitted in the period: ward, bed, consultant, days, and the bills of the stay as they stand — the figures of the Admission report.',
    filters: ['doctor', 'patient'], defaults: ['ip_no', 'uhid', 'patient', 'consultant', 'ward', 'bed', 'admitted_on', 'discharged_on', 'days', 'status', 'billed', 'balance'],
    fields: [T('ip_no', 'IP no'), D('admitted_on', 'Admitted on'), DT('admitted_at', 'Admitted at'), D('discharged_on', 'Discharged on'), T('month', 'Month of admission'), T('uhid', 'Patient id'), T('patient', 'Patient name'),
      T('gender', 'Gender', { values: GENDERS }), N('age', 'Age', { sum: false }), T('mobile', 'Mobile'), T('consultant', 'Consultant', { values: DOCTORS }), T('ward', 'Ward', { values: WARDS }), T('bed', 'Bed'),
      C('category', 'Patient category', { values: held('admissions', 'financial_category') }), C('admission_type', 'Admission type', { values: held('admissions', 'admission_type') }), C('status', 'Status', { values: held('admissions', 'status', "AND status<>'requested'") }),
      C('outcome', 'Outcome', { values: held('admissions', 'discharge_type') }), T('diagnosis', 'Diagnosis'),
      N('days', 'Days'), M('billed', 'Bill amount'), M('paid', 'Paid'), M('balance', 'Balance')],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.doctor_id) { w.push('a.consultant_id=?'); a.push(q.doctor_id); }
      likePatient(w, a, q);
      const bill = (c) => `(SELECT round(coalesce(sum(x.${c}),0),2) FROM bills x WHERE x.encounter_id=a.encounter_id AND x.status<>'cancelled')`;
      return all(`SELECT p.id _patient_id, a.ip_no, date(a.admitted_at) admitted_on, a.admitted_at, coalesce(date(a.discharged_at),'') discharged_on, substr(a.admitted_at,1,7) month, p.uhid, p.name patient,
          coalesce(p.gender,'') gender, p.age_years age, coalesce(p.mobile,'') mobile, coalesce(u.name,'') consultant, coalesce(w.name,'') ward, coalesce(bd.bed_no,'') bed, coalesce(a.financial_category,'') category,
          coalesce(a.admission_type,'') admission_type, a.status, coalesce(a.discharge_type,'') outcome, coalesce(a.diagnosis,'') diagnosis,
          round(julianday(coalesce(a.discharged_at, datetime('now','localtime'))) - julianday(a.admitted_at),1) days, ${bill('total')} billed, ${bill('paid')} paid, ${bill('balance')} balance
        FROM admissions a JOIN patients p ON p.id=a.patient_id LEFT JOIN users u ON u.id=a.consultant_id LEFT JOIN beds bd ON bd.id=a.bed_id LEFT JOIN wards w ON w.id=bd.ward_id
        WHERE a.status<>'requested' AND date(a.admitted_at) BETWEEN ? AND ? ${and(w)} ORDER BY a.id`, ...a);
    },
  },

  bills: {
    desk: 'Reception', label: 'Bills', unit: 'Bills', perm: 'reports.reception', period: 'by bill date',
    hint: 'One line a bill of the reception desks: OP, lab, scan, procedure and in-patient bills. Cancelled bills are left out; pharmacy bills are in “Pharmacy sale lines”.',
    filters: ['doctor', 'biller', 'encounter_type', 'category', 'patient'], defaults: ['bill_date', 'bill_no', 'uhid', 'patient', 'bill_type', 'doctor', 'gross', 'discount', 'total', 'paid', 'balance', 'status'],
    fields: BILL_FIELDS(BILL_TYPES),
    rows: (q) => billRows(q, false),
  },

  charges: {
    desk: 'Reception', label: 'Charge lines', unit: 'Charge lines', perm: 'reports.reception', period: 'by bill date',
    hint: 'One line a charge on a bill of the reception desks — every consultation, test, scan, procedure, bed day and other service — with its category, doctor, who referred and who billed. The same lines as the category-wise report.',
    filters: ['doctor', 'biller', 'encounter_type', 'svc_category', 'referral'], defaults: ['at', 'uhid', 'patient', 'visit', 'bill_no', 'category', 'service', 'qty', 'doctor', 'amount'],
    fields: [DT('at', 'Bill date and time'), D('day', 'Bill date'), T('month', 'Month'), T('bill_no', 'Bill no'), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('visit', 'OP / IP', { values: ['OP', 'IP'] }),
      T('category', 'Category', { values: () => SERVICE_CATEGORIES }), T('service', 'Service'), N('qty', 'Qty'), M('amount', 'Amount'), T('doctor', 'Doctor', { values: DOCTORS }), T('referred_by', 'Referred by'),
      T('billed_by', 'Billed by', { values: USERS }), T('disc', 'Discount given', { values: ['YES', 'No'] })],
    rows(q) { return chargeLines({ ...q, x: {} }).map((l) => ({ ...l, day: String(l.at || '').slice(0, 10), month: String(l.at || '').slice(0, 7) })); },
  },

  receipts: {
    desk: 'Reception', label: 'Receipts', unit: 'Receipts', perm: 'reports.reception', period: 'by the day the money was received',
    hint: 'One line a receipt of the reception desks: advances, payments and refunds (a refund is in minus). Cancelled receipts are left out; pharmacy receipts are not in it.',
    filters: ['cashier', 'mode', 'encounter_type', 'patient'], defaults: ['pay_date', 'receipt_no', 'uhid', 'patient', 'bill_no', 'kind', 'mode', 'amount', 'received_by'],
    fields: RECEIPT_FIELDS(BILL_TYPES),
    rows: (q) => receiptRows(q, false),
  },

  pharmacy_lines: {
    desk: 'Pharmacy', label: 'Pharmacy sale lines', unit: 'Item lines', perm: 'reports.pharmacy', period: 'by the day of the sale',
    hint: 'One line an item sold or issued by the pharmacy, with batch, store, tax and who sold it. A return is a line in minus. The same lines as the pharmacy sales report.',
    filters: ['store', 'doctor', 'biller', 'encounter_type', 'patient'], defaults: ['at', 'bill_no', 'uhid', 'patient', 'visit', 'item', 'batch_no', 'qty', 'rate', 'tax', 'net', 'ordered_by'],
    fields: [DT('at', 'Order date and time'), D('day', 'Order date'), T('month', 'Month'), T('bill_no', 'Order no'), T('uhid', 'Patient id'), T('patient', 'Customer name'), T('visit', 'Service type', { values: ['OP', 'IP'] }),
      T('file_id', 'File id'), T('doctor', 'Doctor', { values: DOCTORS }), T('kind', 'Sale or return', { values: ['Sale', 'Return'] }), T('item', 'Item'), T('brand', 'Brand'), T('generic', 'Composition'), T('batch_no', 'Batch'), D('expiry', 'Expiry'), T('store', 'Store', { values: STORES }),
      N('qty', 'Qty'), M('rate', 'Rate', { sum: false }), M('billed', 'Billed amount'), M('discount', 'Discount amount'), N('gst_pct', 'GST %', { sum: false }), M('tax', 'Tax'), M('net', 'Net amount'), T('mode', 'Payment mode'),
      T('ordered_by', 'Ordered by', { values: USERS })],
    rows(q) { return pharmacySaleLines(q).map((l) => ({ ...l, day: l.d, month: String(l.d || '').slice(0, 7), kind: l.is_return ? 'Return' : 'Sale', batch_no: l.batch_no || '', expiry: l.expiry || '', _bill_id: l.bid, _patient_id: l.patient_id })); },
  },

  stock: {
    desk: 'Pharmacy', label: 'Medicine stock now', unit: 'Batches', perm: 'reports.pharmacy', period: null,
    hint: 'One line a batch in stock at this moment, in every store, with its value at cost and at selling price. It has no period.',
    filters: ['store'], defaults: ['item', 'batch_no', 'expiry', 'store', 'qty', 'selling_price', 'sale_value'],
    fields: [T('item', 'Item'), T('generic', 'Generic'), T('manufacturer', 'Manufacturer'), T('form', 'Form'), T('batch_no', 'Batch'), D('expiry', 'Expiry'), T('expiry_month', 'Expiry month'),
      T('expiry_state', 'Expiry state', { values: ['Expired', 'Within 90 days', 'Good', 'No expiry date'] }), T('store', 'Store', { values: STORES }), T('supplier', 'Supplier'), N('qty', 'Qty'), M('mrp', 'MRP', { sum: false }),
      M('selling_price', 'Selling price', { sum: false }), M('purchase_rate', 'Cost per unit', { sum: false }), M('cost_value', 'Value at cost'), M('sale_value', 'Value at selling price')],
    rows(q) {
      const w = [], a = [];
      if (q.store) { w.push('mb.location=?'); a.push(q.store); }
      return all(`SELECT m.name item, coalesce(m.generic,'') generic, coalesce(m.manufacturer,'') manufacturer, coalesce(m.form,'') form, mb.batch_no, mb.expiry, substr(mb.expiry,1,7) expiry_month,
          CASE WHEN coalesce(mb.expiry,'')='' THEN 'No expiry date' WHEN mb.expiry<=date('now','localtime') THEN 'Expired' WHEN mb.expiry<=date('now','localtime','+90 days') THEN 'Within 90 days' ELSE 'Good' END expiry_state,
          coalesce(mb.location,'') store, coalesce(s.name,'') supplier, mb.qty, mb.mrp, coalesce(mb.selling_price, mb.mrp) selling_price, mb.purchase_rate,
          round(mb.qty * mb.purchase_rate,2) cost_value, round(mb.qty * coalesce(mb.selling_price, mb.mrp),2) sale_value
        FROM medicine_batches mb JOIN medicines m ON m.id=mb.medicine_id LEFT JOIN suppliers s ON s.id=mb.supplier_id WHERE mb.qty>0 ${and(w)} ORDER BY m.name, mb.expiry`, ...a);
    },
  },

  /* ---- laboratory */

  lab_tests: {
    desk: 'Laboratory', label: 'Lab tests', unit: 'Tests', perm: 'reports.lab', period: 'by the day the test was ordered',
    hint: 'One line a laboratory test ordered in the period: who asked for it, where it stands, when the sample was taken and the report released, how long that took, whether it went to an outside centre, and its bill. Cancelled tests are left out.',
    filters: ['doctor', 'encounter_type', 'patient'], defaults: ['ordered_on', 'order_no', 'uhid', 'patient', 'test', 'requested_by', 'stage', 'collected_at', 'released_at', 'hours', 'amount'],
    fields: [D('ordered_on', 'Ordered on'), DT('ordered_at', 'Ordered at'), T('month', 'Month'), T('order_no', 'Order no'), T('sample_id', 'Sample no'), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('gender', 'Gender', { values: GENDERS }),
      N('age', 'Age', { sum: false }), T('visit', 'OP / IP', { values: ['OP', 'IP'] }), T('test', 'Test'), T('section', 'Lab section', { values: held('services', 'lab_section', "AND category='lab'") }), T('sample_type', 'Sample'),
      C('priority', 'Priority', { values: held('orders', 'priority') }), T('stage', 'Where it stands', { values: LAB_STAGES }), T('amended', 'Report amended', { values: ['Yes', 'No'] }),
      T('requested_by', 'Requested by'), T('entered_by', 'Entered by', { values: USERS }), C('source', 'Ordered from', { values: held('orders', 'order_source', "AND category='lab'") }),
      T('done_at', 'Done at', { values: ['In-house', 'Outside centre'] }), T('centre', 'Outside centre'), DT('collected_at', 'Sample taken at'), DT('released_at', 'Report released at'), T('released_by', 'Released by', { values: USERS }),
      N('hours', 'Hours from order to report', { sum: false }), N('waiting', 'Hours waiting (not yet released)', { sum: false }), N('promised', 'Promised hours', { sum: false }),
      T('in_time', 'Within the promised time', { values: ['Yes', 'No', 'Not released yet', 'No promised time'] }), N('abnormal', 'High or low values'), N('critical', 'Critical values'), N('recollections', 'Samples taken again'),
      T('bill_no', 'Bill no'), M('amount', 'Billed amount'), C('bill_status', 'Payment of the bill', { values: held('bills', 'status', "AND status<>'cancelled'") })],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.doctor_id) { w.push('(e.doctor_id=? OR o.ordered_by=?)'); a.push(q.doctor_id, q.doctor_id); }
      if (q.encounter_type) { w.push(`${VISIT_OF_ORDER}=?`); a.push(q.encounter_type); }
      likePatient(w, a, q);
      const wait = (to) => `(julianday(${to}) - julianday(o.ordered_at))`;
      // the bill line and the flagged values of an order are read once for all orders, not once an order
      return all(`SELECT p.id _patient_id, b.id _bill_id, date(o.ordered_at) ordered_on, o.ordered_at, substr(o.ordered_at,1,7) month, o.order_no, coalesce(o.sample_id,'') sample_id, p.uhid, p.name patient, coalesce(p.gender,'') gender, p.age_years age,
          ${VISIT_OF_ORDER} visit, coalesce(nullif(o.label,''), s.name, '') test, coalesce(s.lab_section,'') section, coalesce(s.sample_type,'') sample_type, coalesce(o.priority,'routine') priority,
          CASE o.status WHEN 'awaiting_payment' THEN 'Waiting for payment' WHEN 'ordered' THEN 'Ordered' WHEN 'collected' THEN 'Sample taken' WHEN 'in_progress' THEN 'In progress' WHEN 'reported' THEN 'Results typed (not released)'
            WHEN 'verified' THEN 'Released' WHEN 'completed' THEN 'Released' ELSE upper(substr(o.status,1,1)) || replace(substr(o.status,2),'_',' ') END stage,
          CASE WHEN o.result_stage='amended' THEN 'Yes' ELSE 'No' END amended, coalesce(${REQUESTED_BY_SQL},'') requested_by, coalesce(u.name,'') entered_by, coalesce(o.order_source,'') source,
          CASE WHEN o.order_dest='outsourced' THEN 'Outside centre' ELSE 'In-house' END done_at, coalesce(dp.name,'') centre, coalesce(o.collected_at,'') collected_at,
          CASE WHEN ${RELEASED} THEN coalesce(${RELEASED_AT},'') ELSE '' END released_at, CASE WHEN ${RELEASED} THEN coalesce(v.name,'') ELSE '' END released_by,
          CASE WHEN ${RELEASED} AND ${RELEASED_AT} IS NOT NULL THEN round(${wait(RELEASED_AT)} * 24, 1) END hours,
          CASE WHEN ${RELEASED} THEN NULL ELSE round(${wait("'now','localtime'")} * 24, 1) END waiting, CASE WHEN coalesce(s.tat_minutes,0)>0 THEN round(s.tat_minutes / 60.0, 1) END promised,
          CASE WHEN coalesce(s.tat_minutes,0)<=0 THEN 'No promised time'
            WHEN ${RELEASED} THEN CASE WHEN ${wait(RELEASED_AT)} * 1440 <= s.tat_minutes THEN 'Yes' ELSE 'No' END
            WHEN ${wait("'now','localtime'")} * 1440 > s.tat_minutes THEN 'No' ELSE 'Not released yet' END in_time,
          CASE WHEN ${RELEASED} THEN coalesce(lr.abnormal,0) ELSE 0 END abnormal, CASE WHEN ${RELEASED} THEN coalesce(lr.critical,0) ELSE 0 END critical, coalesce(o.recollect_count,0) recollections,
          coalesce(b.bill_no,'') bill_no, coalesce(bi.amount,0) amount, coalesce(b.status,'') bill_status
        FROM orders o JOIN patients p ON p.id=o.patient_id LEFT JOIN services s ON s.id=o.service_id LEFT JOIN users u ON u.id=o.ordered_by LEFT JOIN users v ON v.id=o.verified_by
          LEFT JOIN encounters e ON e.id=o.encounter_id LEFT JOIN diagnostic_providers dp ON dp.id=o.provider_id
          LEFT JOIN (SELECT x.order_id, min(x.id) item_id FROM bill_items x JOIN bills xb ON xb.id=x.bill_id WHERE x.order_id IS NOT NULL AND xb.status<>'cancelled' GROUP BY x.order_id) ol ON ol.order_id=o.id
          LEFT JOIN bill_items bi ON bi.id=ol.item_id LEFT JOIN bills b ON b.id=bi.bill_id
          LEFT JOIN (SELECT order_id, sum(flag IN ('high','low')) abnormal, sum(flag='critical') critical FROM lab_results GROUP BY order_id) lr ON lr.order_id=o.id
        WHERE o.category='lab' AND o.status<>'cancelled' AND date(o.ordered_at) BETWEEN ? AND ? ${and(w)} ORDER BY o.id`, ...a);
    },
  },

  lab_values: {
    desk: 'Laboratory', label: 'Lab result values', unit: 'Values', perm: 'reports.lab', period: 'by the day the report was released',
    hint: 'One line a value of a released lab report: the test, what was measured, the value with its unit and normal range, and whether it is high, low or critical. A test whose report is not released yet is not in it; a sub-heading of a report is not a value.',
    filters: ['doctor', 'encounter_type', 'patient'], defaults: ['released_on', 'order_no', 'uhid', 'patient', 'age', 'gender', 'test', 'measured', 'value', 'unit', 'ref_range', 'flag'],
    fields: [D('released_on', 'Released on'), DT('released_at', 'Released at'), T('month', 'Month'), T('order_no', 'Order no'), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('gender', 'Gender', { values: GENDERS }), N('age', 'Age', { sum: false }),
      T('visit', 'OP / IP', { values: ['OP', 'IP'] }), T('test', 'Test'), T('section', 'Lab section', { values: held('services', 'lab_section', "AND category='lab'") }), T('measured', 'Measured'), T('value', 'Value'),
      N('figure', 'Value as a number', { sum: false }), T('unit', 'Unit'), T('ref_range', 'Normal range'), T('flag', 'Flag', { values: ['High', 'Low', 'Critical', 'Not flagged'] }), T('requested_by', 'Requested by'),
      T('typed_by', 'Typed by', { values: USERS }), T('released_by', 'Released by', { values: USERS })],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.doctor_id) { w.push('(e.doctor_id=? OR o.ordered_by=?)'); a.push(q.doctor_id, q.doctor_id); }
      if (q.encounter_type) { w.push(`${VISIT_OF_ORDER}=?`); a.push(q.encounter_type); }
      likePatient(w, a, q);
      return all(`SELECT p.id _patient_id, date(${RELEASED_AT}) released_on, ${RELEASED_AT} released_at, substr(${RELEASED_AT},1,7) month, o.order_no, p.uhid, p.name patient, coalesce(p.gender,'') gender, p.age_years age, ${VISIT_OF_ORDER} visit,
          coalesce(nullif(o.label,''), s.name, '') test, coalesce(s.lab_section,'') section, coalesce(r.name,'') measured, coalesce(r.value,'') value,
          CASE WHEN trim(coalesce(r.value,'')) GLOB '*[0-9]*' AND trim(r.value) NOT GLOB '*[^0-9.]*' THEN CAST(trim(r.value) AS REAL) END figure, coalesce(r.unit,'') unit, coalesce(r.ref_range,'') ref_range,
          CASE coalesce(r.flag,'') WHEN 'high' THEN 'High' WHEN 'low' THEN 'Low' WHEN 'critical' THEN 'Critical' WHEN '' THEN 'Not flagged' ELSE upper(substr(r.flag,1,1)) || substr(r.flag,2) END flag,
          coalesce(${REQUESTED_BY_SQL},'') requested_by, coalesce(tb.name,'') typed_by, coalesce(v.name,'') released_by
        FROM lab_results r JOIN orders o ON o.id=r.order_id JOIN patients p ON p.id=o.patient_id LEFT JOIN services s ON s.id=o.service_id LEFT JOIN users u ON u.id=o.ordered_by LEFT JOIN users v ON v.id=o.verified_by
          LEFT JOIN users tb ON tb.id=r.entered_by LEFT JOIN encounters e ON e.id=o.encounter_id LEFT JOIN lab_params lp ON lp.id=r.param_id
        WHERE o.category='lab' AND ${RELEASED} AND date(${RELEASED_AT}) BETWEEN ? AND ? AND coalesce(lp.result_type,'')<>'heading' ${and(w)} ORDER BY o.id, r.id`, ...a);
    },
  },

  lab_consumables: {
    desk: 'Laboratory', label: 'Lab consumables used', unit: 'Item uses', perm: 'reports.lab', period: 'by the day the item was used',
    hint: 'One line an item the laboratory used for a test (tube, reagent, kit): the test and patient, the item and batch, at collection or processing, how much was used or found short, whether the sample was taken again, and its cost at the purchase rate. The same lines as the lab consumables report.',
    filters: ['encounter_type', 'patient'], defaults: ['used_on', 'order_no', 'uhid', 'patient', 'test', 'item', 'stage', 'qty_used', 'qty_short', 'cost'],
    fields: [D('used_on', 'Used on'), DT('used_at', 'Used at'), T('month', 'Month'), T('order_no', 'Order no'), T('sample_id', 'Sample no'), T('uhid', 'Patient id'), T('patient', 'Patient name'),
      T('visit', 'OP / IP', { values: ['OP', 'IP'] }), T('test', 'Test'), T('section', 'Lab section', { values: held('services', 'lab_section', "AND category='lab'") }),
      T('done_at', 'Done at', { values: ['In-house', 'Outside centre'] }), T('item', 'Item'), T('batch', 'Batch'), T('stage', 'When used', { values: ['Collection', 'Processing'] }),
      T('state', 'Used or short', { values: ['Used', 'Short (not in stock)'] }), N('qty_used', 'Quantity used'), N('qty_short', 'Quantity short'),
      T('recollection', 'Sample taken again', { values: ['Yes', 'No'] }), M('cost', 'Cost'), T('recorded_by', 'Recorded by', { values: USERS })],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.encounter_type) { w.push(`${VISIT_OF_ORDER}=?`); a.push(q.encounter_type); }
      likePatient(w, a, q);
      return all(`SELECT p.id _patient_id, date(lc.created_at) used_on, lc.created_at used_at, substr(lc.created_at,1,7) month, o.order_no, coalesce(o.sample_id,'') sample_id, p.uhid, p.name patient,
          ${VISIT_OF_ORDER} visit, coalesce(s.name, nullif(o.label,''), '') test, coalesce(s.lab_section,'') section, CASE WHEN o.order_dest='outsourced' THEN 'Outside centre' ELSE 'In-house' END done_at,
          m.name item, coalesce(mb.batch_no,'') batch, CASE lc.stage WHEN 'collection' THEN 'Collection' ELSE 'Processing' END stage,
          CASE lc.status WHEN 'short' THEN 'Short (not in stock)' ELSE 'Used' END state, CASE WHEN lc.status='used' THEN lc.qty ELSE 0 END qty_used, CASE WHEN lc.status='short' THEN lc.qty ELSE 0 END qty_short,
          CASE WHEN lc.recollection=1 THEN 'Yes' ELSE 'No' END recollection, round(lc.cost,2) cost, coalesce(u.name,'') recorded_by
        FROM lab_consumption lc JOIN medicines m ON m.id=lc.medicine_id JOIN orders o ON o.id=lc.order_id JOIN patients p ON p.id=o.patient_id LEFT JOIN services s ON s.id=lc.service_id
          LEFT JOIN medicine_batches mb ON mb.id=lc.batch_id LEFT JOIN users u ON u.id=lc.created_by LEFT JOIN encounters e ON e.id=o.encounter_id
        WHERE date(lc.created_at) BETWEEN ? AND ? ${and(w)} ORDER BY lc.id`, ...a);
    },
  },

  /* ---- scans and X-ray */

  scans: {
    desk: 'Scans & X-ray', label: 'Scans and X-rays', unit: 'Scans', perm: 'reports.imaging', period: 'by the day the scan was ordered',
    hint: 'One line a scan, X-ray, ECG or echo ordered in the period: who asked for it, the kind, where it stands, when it was booked and the report released, how long that took, whether it went to an outside centre, and its bill. Cancelled scans are left out.',
    filters: ['doctor', 'encounter_type', 'patient'], defaults: ['ordered_on', 'order_no', 'uhid', 'patient', 'scan', 'modality', 'requested_by', 'stage', 'released_at', 'hours', 'amount'],
    fields: [D('ordered_on', 'Ordered on'), DT('ordered_at', 'Ordered at'), T('month', 'Month'), T('order_no', 'Order no'), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('gender', 'Gender', { values: GENDERS }),
      N('age', 'Age', { sum: false }), T('visit', 'OP / IP', { values: ['OP', 'IP'] }), T('scan', 'Scan'), T('modality', 'Kind', { values: held('orders', 'modality', "AND category='imaging'") }),
      C('priority', 'Priority', { values: held('orders', 'priority', "AND category='imaging'") }), T('stage', 'Where it stands', { values: SCAN_STAGES }), T('amended', 'Report amended', { values: ['Yes', 'No'] }),
      T('requested_by', 'Requested by'), T('entered_by', 'Entered by', { values: USERS }), C('source', 'Ordered from', { values: held('orders', 'order_source', "AND category='imaging'") }),
      T('done_at', 'Done at', { values: ['In-house', 'Outside centre'] }), T('centre', 'Outside centre'), DT('scheduled_at', 'Booked for'), T('room', 'Room'),
      DT('released_at', 'Report released at'), T('released_by', 'Released by', { values: USERS }),
      N('hours', 'Hours from order to report', { sum: false }), N('waiting', 'Hours waiting (not yet released)', { sum: false }), N('promised', 'Promised hours', { sum: false }),
      T('in_time', 'Within the promised time', { values: ['Yes', 'No', 'Not released yet', 'No promised time'] }),
      T('bill_no', 'Bill no'), M('amount', 'Billed amount'), C('bill_status', 'Payment of the bill', { values: held('bills', 'status', "AND status<>'cancelled'") })],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.doctor_id) { w.push('(e.doctor_id=? OR o.ordered_by=?)'); a.push(q.doctor_id, q.doctor_id); }
      if (q.encounter_type) { w.push(`${VISIT_OF_ORDER}=?`); a.push(q.encounter_type); }
      likePatient(w, a, q);
      const wait = (to) => `(julianday(${to}) - julianday(o.ordered_at))`;
      return all(`SELECT p.id _patient_id, b.id _bill_id, date(o.ordered_at) ordered_on, o.ordered_at, substr(o.ordered_at,1,7) month, o.order_no, p.uhid, p.name patient, coalesce(p.gender,'') gender, p.age_years age,
          ${VISIT_OF_ORDER} visit, coalesce(nullif(o.label,''), s.name, '') scan, coalesce(o.modality,'') modality, coalesce(o.priority,'routine') priority,
          CASE o.status WHEN 'awaiting_payment' THEN 'Waiting for payment' WHEN 'ordered' THEN 'Ordered' WHEN 'scheduled' THEN 'Booked' WHEN 'in_progress' THEN 'In progress'
            WHEN 'reported' THEN 'Report saved (not released)' WHEN 'verified' THEN 'Released' WHEN 'completed' THEN 'Released' ELSE upper(substr(o.status,1,1)) || replace(substr(o.status,2),'_',' ') END stage,
          CASE WHEN o.result_stage='amended' OR rp.status='amended' THEN 'Yes' ELSE 'No' END amended, coalesce(${REQUESTED_BY_SQL},'') requested_by, coalesce(u.name,'') entered_by, coalesce(o.order_source,'') source,
          CASE WHEN o.order_dest='outsourced' THEN 'Outside centre' ELSE 'In-house' END done_at, coalesce(dp.name,'') centre, coalesce(o.scheduled_at,'') scheduled_at, coalesce(o.room,'') room,
          CASE WHEN ${RELEASED} THEN coalesce(${RELEASED_AT},'') ELSE '' END released_at, CASE WHEN ${RELEASED} THEN coalesce(v.name,'') ELSE '' END released_by,
          CASE WHEN ${RELEASED} AND ${RELEASED_AT} IS NOT NULL THEN round(${wait(RELEASED_AT)} * 24, 1) END hours,
          CASE WHEN ${RELEASED} THEN NULL ELSE round(${wait("'now','localtime'")} * 24, 1) END waiting, CASE WHEN coalesce(s.tat_minutes,0)>0 THEN round(s.tat_minutes / 60.0, 1) END promised,
          CASE WHEN coalesce(s.tat_minutes,0)<=0 THEN 'No promised time'
            WHEN ${RELEASED} THEN CASE WHEN ${wait(RELEASED_AT)} * 1440 <= s.tat_minutes THEN 'Yes' ELSE 'No' END
            WHEN ${wait("'now','localtime'")} * 1440 > s.tat_minutes THEN 'No' ELSE 'Not released yet' END in_time,
          coalesce(b.bill_no,'') bill_no, coalesce(bi.amount,0) amount, coalesce(b.status,'') bill_status
        FROM orders o JOIN patients p ON p.id=o.patient_id LEFT JOIN services s ON s.id=o.service_id LEFT JOIN users u ON u.id=o.ordered_by LEFT JOIN users v ON v.id=o.verified_by
          LEFT JOIN encounters e ON e.id=o.encounter_id LEFT JOIN diagnostic_providers dp ON dp.id=o.provider_id
          LEFT JOIN (SELECT order_id, max(id) id FROM reports GROUP BY order_id) lr ON lr.order_id=o.id LEFT JOIN reports rp ON rp.id=lr.id
          LEFT JOIN (SELECT x.order_id, min(x.id) item_id FROM bill_items x JOIN bills xb ON xb.id=x.bill_id WHERE x.order_id IS NOT NULL AND xb.status<>'cancelled' GROUP BY x.order_id) ol ON ol.order_id=o.id
          LEFT JOIN bill_items bi ON bi.id=ol.item_id LEFT JOIN bills b ON b.id=bi.bill_id
        WHERE o.category='imaging' AND o.status<>'cancelled' AND date(o.ordered_at) BETWEEN ? AND ? ${and(w)} ORDER BY o.id`, ...a);
    },
  },

  /* ---- pharmacy: what came in, what moved, what is kept */

  purchase_lines: {
    desk: 'Pharmacy', label: 'Purchases (GRN lines)', unit: 'GRN lines', perm: 'reports.pharmacy', period: 'by the day the goods were received',
    hint: 'One line an item received on a GRN: supplier, invoice, batch, expiry, packs bought and free, rate, tax and value. The same lines as the purchase register. A GRN that was corrected is left out.',
    filters: ['medicine', 'manufacturer'], defaults: ['received_on', 'grn_no', 'supplier', 'invoice_no', 'item', 'batch_no', 'expiry', 'qty', 'free_qty', 'rate', 'taxable', 'tax', 'net'],
    fields: [D('received_on', 'Received on'), T('month', 'Month'), T('grn_no', 'GRN no'), T('invoice_no', 'Invoice no'), D('invoice_date', 'Invoice date'), T('supplier', 'Supplier', { values: SUPPLIERS }), T('item', 'Item'), T('generic', 'Generic'),
      T('manufacturer', 'Manufacturer'), T('hsn', 'HSN'), T('batch_no', 'Batch'), D('expiry', 'Expiry'), N('qty', 'Packs bought'), N('free_qty', 'Packs free'), N('units', 'Units received'), M('rate', 'Rate a pack', { sum: false }),
      M('mrp', 'MRP a pack', { sum: false }), N('discount_pct', 'Discount %', { sum: false }), N('gst_pct', 'GST %', { sum: false }), M('taxable', 'Taxable value'), M('tax', 'GST amount'), M('net', 'Net value'),
      T('received_by', 'Received by', { values: USERS }), T('verified', 'GRN verified', { values: ['Yes', 'No'] })],
    rows(q) {
      const w = [], a = [q.from, q.to];
      likeMedicine(w, a, q);
      return all(`SELECT date(p.received_at) received_on, substr(p.received_at,1,7) month, p.grn_no, coalesce(p.invoice_no,'') invoice_no, coalesce(p.invoice_date,'') invoice_date, s.name supplier, m.name item,
          coalesce(nullif(i.generic,''), m.generic, '') generic, coalesce(nullif(i.manufacturer,''), m.manufacturer, '') manufacturer, coalesce(nullif(i.hsn,''), m.hsn, '') hsn, coalesce(i.batch_no,'') batch_no, coalesce(mb.expiry, i.expiry, '') expiry,
          i.qty, coalesce(i.free_qty,0) free_qty, coalesce(i.units_received,0) units, i.rate, i.mrp, coalesce(i.discount_pct,0) discount_pct, coalesce(i.gst_pct,0) gst_pct, coalesce(i.taxable_value,0) taxable,
          round(coalesce(i.cgst_amount,0) + coalesce(i.sgst_amount,0) + coalesce(i.igst_amount,0),2) tax, coalesce(i.net_value,0) net, coalesce(u.name,'') received_by, CASE WHEN p.verified_at IS NULL THEN 'No' ELSE 'Yes' END verified
        FROM purchase_items i JOIN purchases p ON p.id=i.purchase_id JOIN suppliers s ON s.id=p.supplier_id JOIN medicines m ON m.id=i.medicine_id LEFT JOIN medicine_batches mb ON mb.id=i.batch_id LEFT JOIN users u ON u.id=p.received_by
        WHERE p.status<>'corrected' AND date(p.received_at) BETWEEN ? AND ? ${and(w)} ORDER BY p.id, i.id`, ...a);
    },
  },

  grns: {
    desk: 'Pharmacy', label: 'GRNs (supplier bills)', unit: 'GRNs', perm: 'reports.pharmacy', period: 'by the day the goods were received',
    hint: 'One line a GRN: supplier, invoice, value and tax, what was paid and what is still owed. The same lines as the GRN register. A GRN that was corrected is left out.',
    filters: [], defaults: ['received_on', 'grn_no', 'supplier', 'invoice_no', 'invoice_date', 'taxable', 'tax', 'total', 'paid', 'due', 'verified'],
    fields: [D('received_on', 'Received on'), T('month', 'Month'), T('grn_no', 'GRN no'), T('supplier', 'Supplier', { values: SUPPLIERS }), T('invoice_no', 'Invoice no'), D('invoice_date', 'Invoice date'), D('due_date', 'To be paid by'),
      N('items', 'Items'), M('taxable', 'Taxable value'), M('cgst', 'CGST'), M('sgst', 'SGST'), M('igst', 'IGST'), M('tax', 'GST amount'), M('discount', 'Discount'), M('total', 'Net amount'), M('paid', 'Paid'), M('due', 'Due'),
      T('paid_state', 'Paid', { values: ['In full', 'In part', 'Not yet'] }), T('verified', 'Verified', { values: ['Yes', 'No'] }), T('received_by', 'Received by', { values: USERS }), T('verified_by', 'Verified by', { values: USERS }), T('remarks', 'Remarks')],
    rows(q) {
      return all(`SELECT date(p.received_at) received_on, substr(p.received_at,1,7) month, p.grn_no, s.name supplier, coalesce(p.invoice_no,'') invoice_no, coalesce(p.invoice_date,'') invoice_date, coalesce(p.due_date,'') due_date,
          (SELECT count(*) FROM purchase_items i WHERE i.purchase_id=p.id) items, round(p.gross - p.discount,2) taxable, coalesce(p.cgst,0) cgst, coalesce(p.sgst,0) sgst, coalesce(p.igst,0) igst, round(coalesce(p.cgst,0) + coalesce(p.sgst,0) + coalesce(p.igst,0),2) tax, p.discount, p.total, p.paid, round(p.total - p.paid,2) due,
          CASE WHEN p.total - p.paid <= 0.005 THEN 'In full' WHEN p.paid > 0.005 THEN 'In part' ELSE 'Not yet' END paid_state, CASE WHEN p.verified_at IS NULL THEN 'No' ELSE 'Yes' END verified,
          coalesce(u.name,'') received_by, coalesce(vu.name,'') verified_by, coalesce(p.remarks,'') remarks
        FROM purchases p JOIN suppliers s ON s.id=p.supplier_id LEFT JOIN users u ON u.id=p.received_by LEFT JOIN users vu ON vu.id=p.verified_by
        WHERE p.status<>'corrected' AND date(p.received_at) BETWEEN ? AND ? ORDER BY p.id`, q.from, q.to);
    },
  },

  stock_moves: {
    desk: 'Pharmacy', label: 'Stock movements', unit: 'Movements', perm: 'reports.pharmacy', period: 'by the day of the movement',
    hint: 'One line each time a batch went into or out of a store: received on a GRN, sold, returned, moved between stores, adjusted, expired or damaged — with the quantity (out is in minus), the balance after it and its value at cost.',
    filters: ['store', 'medicine', 'manufacturer'], defaults: ['at', 'item', 'batch_no', 'store', 'kind', 'qty', 'balance_after', 'value', 'reason', 'moved_by'],
    fields: [DT('at', 'Date and time'), D('day', 'Date'), T('month', 'Month'), T('item', 'Item'), T('generic', 'Generic'), T('manufacturer', 'Manufacturer'), T('batch_no', 'Batch'), D('expiry', 'Expiry'), T('store', 'Store', { values: STORES }),
      C('kind', 'Movement', { values: held('stock_moves', 'move_type') }), T('direction', 'In or out', { values: ['In', 'Out'] }), N('qty', 'Qty (out in minus)'), N('qty_in', 'Qty in'), N('qty_out', 'Qty out'),
      N('balance_after', 'Balance after', { sum: false }), M('value', 'Value at cost'), C('against', 'Against', { values: held('stock_moves', 'ref_type') }), T('reason', 'Reason'), T('moved_by', 'By', { values: USERS })],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.store) { w.push('sm.location=?'); a.push(q.store); }
      likeMedicine(w, a, q);
      return all(`SELECT sm.created_at at, date(sm.created_at) day, substr(sm.created_at,1,7) month, m.name item, coalesce(m.generic,'') generic, coalesce(m.manufacturer,'') manufacturer, coalesce(b.batch_no,'') batch_no, coalesce(b.expiry,'') expiry,
          coalesce(sm.location,'') store, sm.move_type kind, CASE WHEN sm.qty<0 THEN 'Out' ELSE 'In' END direction, sm.qty, CASE WHEN sm.qty>0 THEN sm.qty ELSE 0 END qty_in, CASE WHEN sm.qty<0 THEN -sm.qty ELSE 0 END qty_out,
          sm.balance_after, round(sm.qty * coalesce(b.purchase_rate,0),2) value, coalesce(sm.ref_type,'') against, coalesce(sm.reason,'') reason, coalesce(u.name,'') moved_by
        FROM stock_moves sm JOIN medicines m ON m.id=sm.medicine_id LEFT JOIN medicine_batches b ON b.id=sm.batch_id LEFT JOIN users u ON u.id=sm.created_by
        WHERE date(sm.created_at) BETWEEN ? AND ? ${and(w)} ORDER BY sm.id`, ...a);
    },
  },

  transfer_lines: {
    desk: 'Pharmacy', label: 'Stock transfers (lines)', unit: 'Transfer lines', perm: 'reports.pharmacy', period: 'by the day the transfer was asked for',
    hint: 'One line an item on a stock transfer between stores: from where to where, how much was asked for, approved, issued and received, and where the transfer stands.',
    filters: ['medicine', 'manufacturer'], defaults: ['requested_on', 'transfer_no', 'source', 'destination', 'item', 'qty_requested', 'qty_issued', 'qty_received', 'status', 'requested_by'],
    fields: [D('requested_on', 'Asked on'), DT('requested_at', 'Asked at'), T('month', 'Month'), T('transfer_no', 'Transfer no'), T('source', 'From', { values: held('stock_transfers', 'source') }),
      T('destination', 'To', { values: held('stock_transfers', 'destination') }), C('status', 'Status', { values: held('stock_transfers', 'status') }), T('emergency', 'Emergency', { values: ['Yes', 'No'] }), T('item', 'Item'), T('generic', 'Generic'),
      T('manufacturer', 'Manufacturer'), N('qty_requested', 'Qty asked'), N('qty_approved', 'Qty approved'), N('qty_issued', 'Qty issued'), N('qty_received', 'Qty received'), N('not_received', 'Issued, not received'),
      T('requested_by', 'Asked by', { values: USERS }), T('approved_by', 'Approved by', { values: USERS }), T('issued_by', 'Issued by', { values: USERS }), T('received_by', 'Received by', { values: USERS }), DT('received_at', 'Received at'), T('reason', 'Reason')],
    rows(q) {
      const w = [], a = [q.from, q.to];
      likeMedicine(w, a, q);
      return all(`SELECT date(t.requested_at) requested_on, t.requested_at, substr(t.requested_at,1,7) month, t.transfer_no, t.source, t.destination, t.status, CASE WHEN t.emergency=1 THEN 'Yes' ELSE 'No' END emergency,
          m.name item, coalesce(m.generic,'') generic, coalesce(m.manufacturer,'') manufacturer, coalesce(l.qty_requested,0) qty_requested, coalesce(l.qty_approved,0) qty_approved, coalesce(l.qty_issued,0) qty_issued, coalesce(l.qty_received,0) qty_received,
          CASE WHEN coalesce(l.qty_issued,0) > coalesce(l.qty_received,0) THEN round(coalesce(l.qty_issued,0) - coalesce(l.qty_received,0),2) ELSE 0 END not_received,
          coalesce(ru.name,'') requested_by, coalesce(au.name,'') approved_by, coalesce(iu.name,'') issued_by, coalesce(cu.name,'') received_by, coalesce(t.received_at,'') received_at, coalesce(t.reason,'') reason
        FROM stock_transfer_lines l JOIN stock_transfers t ON t.id=l.transfer_id JOIN medicines m ON m.id=l.medicine_id LEFT JOIN users ru ON ru.id=t.requested_by LEFT JOIN users au ON au.id=coalesce(t.approved_by, t.ratified_by)
          LEFT JOIN users iu ON iu.id=t.issued_by LEFT JOIN users cu ON cu.id=t.received_by
        WHERE date(t.requested_at) BETWEEN ? AND ? ${and(w)} ORDER BY t.id, l.id`, ...a);
    },
  },

  supplier_returns: {
    desk: 'Pharmacy', label: 'Returns to suppliers', unit: 'Returns', perm: 'reports.pharmacy', period: 'by the day of the return',
    hint: 'One line a batch sent back to its supplier: quantity, value at cost, tax and the reason. The same lines as the purchase returns report.',
    filters: ['medicine', 'manufacturer'], defaults: ['returned_on', 'return_no', 'supplier', 'grn_no', 'item', 'batch_no', 'qty', 'value', 'tax', 'total', 'reason'],
    fields: [D('returned_on', 'Returned on'), T('month', 'Month'), T('return_no', 'Return no'), T('supplier', 'Supplier', { values: SUPPLIERS }), T('grn_no', 'GRN no'), T('item', 'Item'), T('generic', 'Generic'), T('manufacturer', 'Manufacturer'),
      T('batch_no', 'Batch'), D('expiry', 'Expiry'), N('qty', 'Qty'), M('value', 'Value at cost'), M('tax', 'GST amount'), M('total', 'Value with GST'), T('reason', 'Reason'), T('returned_by', 'Returned by', { values: USERS })],
    rows(q) {
      const w = [], a = [q.from, q.to];
      likeMedicine(w, a, q);
      return all(`SELECT date(r.created_at) returned_on, substr(r.created_at,1,7) month, r.return_no, s.name supplier, coalesce(p.grn_no,'') grn_no, m.name item, coalesce(m.generic,'') generic, coalesce(m.manufacturer,'') manufacturer,
          coalesce(b.batch_no,'') batch_no, coalesce(b.expiry,'') expiry, r.qty, r.value, round(coalesce(r.cgst,0) + coalesce(r.sgst,0) + coalesce(r.igst,0),2) tax, round(r.value + coalesce(r.cgst,0) + coalesce(r.sgst,0) + coalesce(r.igst,0),2) total, coalesce(r.reason,'') reason, coalesce(u.name,'') returned_by
        FROM purchase_returns r JOIN suppliers s ON s.id=r.supplier_id JOIN medicine_batches b ON b.id=r.batch_id JOIN medicines m ON m.id=b.medicine_id LEFT JOIN purchases p ON p.id=r.purchase_id LEFT JOIN users u ON u.id=r.created_by
        WHERE date(r.created_at) BETWEEN ? AND ? ${and(w)} ORDER BY r.id`, ...a);
    },
  },

  medicines: {
    desk: 'Pharmacy', label: 'Medicines and their stock now', unit: 'Items', perm: 'reports.pharmacy', period: null,
    hint: 'One line an item of the medicine master, with its stock in all stores at this moment, its reorder level, its nearest expiry and when it last came in. It has no period.',
    filters: ['medicine', 'manufacturer'], defaults: ['code', 'item', 'generic', 'manufacturer', 'form', 'qty', 'reorder_level', 'to_reorder', 'nearest_expiry', 'cost_value'],
    fields: [T('code', 'Code'), T('item', 'Item'), T('generic', 'Generic'), T('brand', 'Brand'), T('manufacturer', 'Manufacturer'), T('form', 'Form'), T('strength', 'Strength'), C('kind', 'Kind', { values: held('medicines', 'kind') }),
      T('schedule', 'Schedule'), T('hsn', 'HSN'), N('gst_pct', 'GST %', { sum: false }), T('rack', 'Rack'), T('in_use', 'In use', { values: ['Yes', 'No'] }), N('qty', 'Stock now'), N('batches', 'Batches in stock'),
      N('reorder_level', 'Reorder level', { sum: false }), T('to_reorder', 'To reorder', { values: ['Yes', 'No'] }), D('nearest_expiry', 'Nearest expiry'), N('expired_qty', 'Expired stock'), M('cost_value', 'Value at cost'),
      M('sale_value', 'Value at selling price'), D('last_received', 'Last received')],
    rows(q) {
      const w = [], a = [];
      likeMedicine(w, a, q);
      // the stock of every item is added up once, not once an item
      return all(`SELECT m.code, m.name item, coalesce(m.generic,'') generic, coalesce(m.brand,'') brand, coalesce(m.manufacturer,'') manufacturer, coalesce(m.form,'') form, coalesce(m.strength,'') strength, coalesce(m.kind,'') kind,
          coalesce(m.schedule,'') schedule, coalesce(m.hsn,'') hsn, coalesce(m.gst_pct,0) gst_pct, coalesce(m.rack,'') rack, CASE WHEN m.active=1 THEN 'Yes' ELSE 'No' END in_use, coalesce(st.qty,0) qty, coalesce(st.batches,0) batches,
          coalesce(m.reorder_level,0) reorder_level, CASE WHEN coalesce(m.reorder_level,0)>0 AND coalesce(st.qty,0)<=m.reorder_level THEN 'Yes' ELSE 'No' END to_reorder, coalesce(st.nearest_expiry,'') nearest_expiry,
          coalesce(st.expired_qty,0) expired_qty, coalesce(st.cost_value,0) cost_value, coalesce(st.sale_value,0) sale_value, coalesce(rc.last_received,'') last_received
        FROM medicines m
          LEFT JOIN (SELECT medicine_id, sum(qty) qty, count(*) batches, min(CASE WHEN coalesce(expiry,'')<>'' THEN expiry END) nearest_expiry,
              sum(CASE WHEN coalesce(expiry,'')<>'' AND expiry<=date('now','localtime') THEN qty ELSE 0 END) expired_qty, round(sum(qty * purchase_rate),2) cost_value, round(sum(qty * coalesce(selling_price, mrp)),2) sale_value
            FROM medicine_batches WHERE qty>0 GROUP BY medicine_id) st ON st.medicine_id=m.id
          LEFT JOIN (SELECT i.medicine_id, max(date(p.received_at)) last_received FROM purchase_items i JOIN purchases p ON p.id=i.purchase_id WHERE p.status<>'corrected' GROUP BY i.medicine_id) rc ON rc.medicine_id=m.id
        WHERE 1=1 ${and(w)} ORDER BY m.name`, ...a);
    },
  },

  /* ---- accounts: the books, and the money of every desk together */

  journal: {
    ...BOOKS, label: 'Ledger postings', unit: 'Postings', period: 'by voucher date',
    hint: 'One line a posting of the books: its voucher, the account and its type, debit and credit, what the voucher came from and its narration. The same lines as the day book; a reversed voucher and its reversal are both in it.',
    filters: ['account'], defaults: ['voucher_date', 'voucher_no', 'voucher_type', 'account', 'debit', 'credit', 'narration'],
    fields: [D('voucher_date', 'Voucher date'), T('month', 'Month'), T('voucher_no', 'Voucher no'), T('voucher_type', 'Voucher type', { values: held('journal_vouchers', 'voucher_type') }), C('source', 'Came from', { values: held('journal_vouchers', 'source') }),
      T('account_code', 'Account code'), T('account', 'Account', { values: ACCOUNTS }), C('account_type', 'Account type', { values: ['asset', 'liability', 'equity', 'income', 'expense'] }), C('account_group', 'Account group', { values: held('accounts', 'subtype') }),
      M('debit', 'Debit'), M('credit', 'Credit'), M('net', 'Debit less credit'), T('segment', 'Department', { values: held('journal_lines', 'segment') }), C('category', 'Patient category', { values: held('journal_lines', 'category') }),
      C('party', 'Party', { values: held('journal_lines', 'party_type') }), T('narration', 'Narration'), C('status', 'Voucher status', { values: held('journal_vouchers', 'status') }), T('entered_by', 'Entered by', { values: USERS }), DT('entered_at', 'Entered at')],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.account_id) { w.push('l.account_id=?'); a.push(q.account_id); }
      return all(`SELECT v.id _voucher_id, v.voucher_date, substr(v.voucher_date,1,7) month, v.voucher_no, v.voucher_type, coalesce(v.source,'') source, a.code account_code, a.name account, a.type account_type, coalesce(a.subtype,'') account_group,
          l.debit, l.credit, round(l.debit - l.credit,2) net, coalesce(l.segment,'') segment, coalesce(l.category,'') category, coalesce(l.party_type,'') party, coalesce(nullif(l.memo,''), v.narration, '') narration, v.status,
          coalesce(u.name,'') entered_by, v.created_at entered_at
        FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN accounts a ON a.id=l.account_id LEFT JOIN users u ON u.id=v.created_by
        WHERE v.voucher_date BETWEEN ? AND ? ${and(w)} ORDER BY v.voucher_date, v.id, l.debit DESC`, ...a);
    },
  },

  expenses: {
    ...BOOKS, label: 'Expense vouchers', unit: 'Vouchers', period: 'by the day the money was spent',
    hint: 'One line an expense voucher: its head and account, the vendor, the amount, how it was paid and whether it is approved and paid. The same lines as the expense report.',
    filters: [], defaults: ['spent_on', 'voucher_no', 'head', 'account', 'vendor', 'amount', 'mode', 'status'],
    fields: [D('spent_on', 'Spent on'), T('month', 'Month'), T('voucher_no', 'Voucher no'), T('head', 'Head', { values: held('expenses', 'head') }), T('account', 'Account', { values: ACCOUNTS }), T('vendor', 'Vendor'), T('department', 'Department'),
      M('amount', 'Amount'), C('mode', 'Paid by', { values: held('expenses', 'mode') }), C('status', 'Status', { values: ['pending', 'approved', 'paid', 'rejected'] }), T('reference', 'Reference'), T('remarks', 'Remarks'),
      T('entered_by', 'Entered by', { values: USERS }), T('approved_by', 'Approved by', { values: USERS }), DT('entered_at', 'Entered at')],
    rows(q) {
      return all(`SELECT e.spent_on, substr(e.spent_on,1,7) month, e.voucher_no, e.head, coalesce(a.name,'') account, coalesce(e.vendor,'') vendor, coalesce(e.department,'') department, e.amount, coalesce(e.mode,'') mode, e.status,
          coalesce(e.reference,'') reference, coalesce(e.remarks,'') remarks, coalesce(cu.name,'') entered_by, coalesce(au.name,'') approved_by, e.created_at entered_at
        FROM expenses e LEFT JOIN accounts a ON a.id=e.account_id LEFT JOIN users cu ON cu.id=e.created_by LEFT JOIN users au ON au.id=e.approved_by
        WHERE e.spent_on BETWEEN ? AND ? ORDER BY e.spent_on, e.id`, q.from, q.to);
    },
  },

  all_bills: {
    ...BOOKS, label: 'Bills of every desk', unit: 'Bills', period: 'by bill date',
    hint: 'One line a bill of the hospital — the reception desks and the pharmacy together, with the desk named. Cancelled bills are left out.',
    filters: ['doctor', 'biller', 'encounter_type', 'category', 'patient'], defaults: ['bill_date', 'bill_no', 'desk', 'uhid', 'patient', 'bill_type', 'gross', 'discount', 'total', 'paid', 'balance', 'status'],
    fields: [...BILL_FIELDS(held('bills', 'bill_type')).slice(0, 5), DESK, ...BILL_FIELDS(held('bills', 'bill_type')).slice(5)],
    rows: (q) => billRows(q, true),
  },

  all_receipts: {
    ...BOOKS, label: 'Receipts of every desk', unit: 'Receipts', period: 'by the day the money was received',
    hint: 'One line a receipt of the hospital — the reception desks and the pharmacy together, with the desk named: advances, payments and refunds (a refund is in minus). Cancelled receipts are left out. The same lines as the collection report.',
    filters: ['cashier', 'mode', 'encounter_type', 'patient'], defaults: ['pay_date', 'receipt_no', 'desk', 'uhid', 'patient', 'bill_no', 'kind', 'mode', 'amount', 'received_by'],
    fields: [...RECEIPT_FIELDS(held('bills', 'bill_type')).slice(0, 6), DESK, ...RECEIPT_FIELDS(held('bills', 'bill_type')).slice(6)],
    rows: (q) => receiptRows(q, true),
  },

  settlements: {
    ...BOOKS, label: 'Payer, free and due amounts', unit: 'Entries', period: 'by the day it was entered',
    hint: 'One line each amount of a bill that was not paid at the counter: billed to an insurer, a scheme or a credit party, given free, or left as a due — with what has come from the payer since, what was written off and what the payer still owes. A cancelled entry is left out; what a patient still owes is the Due of the bill.',
    filters: ['patient'], defaults: ['entered_on', 'entry_no', 'bill_no', 'uhid', 'patient', 'kind', 'payer_name', 'amount', 'received', 'open', 'status'],
    fields: [D('entered_on', 'Entered on'), T('month', 'Month'), T('entry_no', 'Entry no'), T('bill_no', 'Bill no'), T('bill_type', 'Bill type', { values: held('bills', 'bill_type') }), T('uhid', 'Patient id'), T('patient', 'Patient name'),
      C('kind', 'Payer, free or due', { values: held('bill_settlements', 'mode') }), T('payer_name', 'Name of the payer'), T('reference', 'Reference'), M('amount', 'Amount'), M('received', 'Received from the payer'), M('written_off', 'Written off'),
      M('to_patient', 'Moved to the patient'), M('open', 'Payer still owes'), C('status', 'Status', { values: held('bill_settlements', 'status', "AND status<>'cancelled'") }), T('reason', 'Reason'), T('entered_by', 'Entered by', { values: USERS }),
      T('approved_by', 'Approved by', { values: USERS }), D('closed_on', 'Closed on')],
    rows(q) {
      const w = [], a = [q.from, q.to];
      likePatient(w, a, q);
      return all(`SELECT b.id _bill_id, p.id _patient_id, date(s.created_at) entered_on, substr(s.created_at,1,7) month, s.settlement_no entry_no, b.bill_no, b.bill_type, p.uhid, p.name patient, s.mode kind, coalesce(s.payer_name,'') payer_name,
          coalesce(s.reference,'') reference, s.amount, s.settled_amount received, s.written_off, s.transferred_to_patient to_patient,
          CASE WHEN s.mode NOT IN ('free','due') AND s.status IN ('open','partially_settled') AND round(s.amount - s.settled_amount - s.written_off - s.transferred_to_patient,2) > 0.005
            THEN round(s.amount - s.settled_amount - s.written_off - s.transferred_to_patient,2) ELSE 0 END open,
          s.status, coalesce(s.reason,'') reason, coalesce(cu.name,'') entered_by, coalesce(au.name,'') approved_by, coalesce(date(s.closed_at),'') closed_on
        FROM bill_settlements s JOIN bills b ON b.id=s.bill_id JOIN patients p ON p.id=s.patient_id LEFT JOIN users cu ON cu.id=s.created_by LEFT JOIN users au ON au.id=s.approved_by
        WHERE s.status<>'cancelled' AND date(s.created_at) BETWEEN ? AND ? ${and(w)} ORDER BY s.id`, ...a);
    },
  },

  supplier_payments: {
    ...BOOKS, label: 'Payments to suppliers', unit: 'Payments', period: 'by the day of payment',
    hint: 'One line a payment made to a supplier: against which GRN, how it was paid and who entered it. A cancelled payment is left out.',
    filters: [], defaults: ['paid_on', 'payment_no', 'supplier', 'grn_no', 'amount', 'mode', 'reference', 'entered_by'],
    fields: [D('paid_on', 'Paid on'), T('month', 'Month'), T('payment_no', 'Payment no'), T('supplier', 'Supplier', { values: SUPPLIERS }), T('grn_no', 'Against GRN'), T('invoice_no', 'Invoice no'), M('amount', 'Amount'),
      C('mode', 'Paid by', { values: ['cash', 'bank_transfer', 'cheque', 'upi'] }), T('reference', 'Reference'), T('notes', 'Notes'), T('entered_by', 'Entered by', { values: USERS }), DT('entered_at', 'Entered at')],
    rows(q) {
      return all(`SELECT sp.paid_on, substr(sp.paid_on,1,7) month, sp.payment_no, s.name supplier, coalesce(p.grn_no,'') grn_no, coalesce(p.invoice_no,'') invoice_no, sp.amount, sp.mode, coalesce(sp.reference,'') reference, coalesce(sp.notes,'') notes,
          coalesce(u.name,'') entered_by, sp.created_at entered_at
        FROM supplier_payments sp JOIN suppliers s ON s.id=sp.supplier_id LEFT JOIN purchases p ON p.id=sp.purchase_id LEFT JOIN users u ON u.id=sp.created_by
        WHERE sp.paid_on BETWEEN ? AND ? AND NOT EXISTS (SELECT 1 FROM journal_vouchers jv WHERE jv.source='supplier_payment' AND jv.source_id=sp.id AND jv.status='reversed') ORDER BY sp.id`, q.from, q.to);
    },
  },

  refunds: {
    ...BOOKS, label: 'Refunds', unit: 'Refunds', period: 'by the day of the refund',
    hint: 'One line a refund given to a patient at any desk: the bill, how the bill had been paid, how the money went back, the reason and who approved it. The same lines as the refund report.',
    filters: [], defaults: ['refunded_on', 'refund_no', 'bill_no', 'desk', 'patient', 'amount', 'paid_by', 'refund_mode', 'reason', 'approved_by'],
    fields: [D('refunded_on', 'Refunded on'), DT('refunded_at', 'Refunded at'), T('month', 'Month'), T('refund_no', 'Refund no'), T('bill_no', 'Bill no'), T('bill_type', 'Bill type', { values: held('bills', 'bill_type') }), DESK, T('patient', 'Patient name'),
      M('amount', 'Amount'), C('paid_by', 'Bill was paid by'), C('refund_mode', 'Refunded by', { values: MODES }), T('reason', 'Reason'), T('approved_by', 'Approved by', { values: USERS })],
    rows(q) {
      return refundAnalysis(q).rows.map((r) => ({ refunded_on: String(r.created_at || '').slice(0, 10), refunded_at: r.created_at, month: String(r.created_at || '').slice(0, 7), refund_no: r.refund_no, bill_no: r.bill_no, bill_type: r.bill_type,
        desk: r.bill_type === 'PHARM' ? 'Pharmacy' : 'Reception', patient: r.patient_name, amount: r.amount, paid_by: r.original_modes || '', refund_mode: r.refund_mode || '', reason: r.reason || '', approved_by: r.approved_by || '' })).reverse();
    },
  },
};
for (const [id, ds] of Object.entries(DATASETS)) ds.id = id;
/** The desks, in the order the builder shows them. */
export const DESKS = ['Reception', 'Laboratory', 'Scans & X-ray', 'Pharmacy', 'Accounts'];

/* ------------------------------------------------------------- what may be chosen */

const summable = (f) => !!f && (f.type === 'money' || f.type === 'number') && f.sum !== false;
const groupable = (f) => !!f && (f.type === 'text' || f.type === 'date');
const OPS = { text: ['is', 'is_not', 'contains', 'empty', 'not_empty'], money: ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'], number: ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'], date: ['empty', 'not_empty'], datetime: ['empty', 'not_empty'] };
const OP_WORDS = { is: 'is', is_not: 'is not', contains: 'contains', empty: 'is empty', not_empty: 'is not empty', gt: 'more than', gte: 'at least', lt: 'less than', lte: 'at most', eq: 'equal to', ne: 'not equal to' };
const BLANK = '(blank)';
/** The most lines a list sends to the browser. Its count and totals are still those of every line, and it says so. */
const MAX_LINES = 20000;
/** The values a condition on a field can choose from, as the report shows them (a code in words). */
const valuesOf = (f) => { const list = typeof f.values === 'function' ? f.values() : f.values; return f.code ? [...new Set(list.map(words).filter(Boolean))] : list; };

/**
 * Everything the builder screen offers this login: the data sets it may read, desk by desk, with their fields, filters
 * and rights. No SQL leaves the server.
 */
export function builderMeta(user) {
  const offered = Object.values(DATASETS).filter((ds) => mayBuildFrom(user, ds.id)).sort((a, b) => DESKS.indexOf(a.desk) - DESKS.indexOf(b.desk));
  return {
    datasets: offered.map((ds) => ({ id: ds.id, desk: ds.desk, label: ds.label, unit: ds.unit, hint: ds.hint, period: ds.period, defaults: ds.defaults,
      rights: rightsOf(ds).map((r) => [r, RIGHTS[r]]), filters: ds.filters.map((k) => [k, FILTERS[k][0]]),
      fields: ds.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, group: groupable(f), sum: summable(f), ops: OPS[f.type].map((o) => [o, OP_WORDS[o]]),
        ...(f.values ? { values: valuesOf(f) } : {}) })) })),
    limits: { columns: 30, group: 2, measures: 10, conditions: 10, lines: 5000 },
  };
}

function cleanCondition(byKey, c) {
  const f = byKey.get(String(c?.field || '')) || fail(400, 'report_field_unknown', { field: String(c?.field || '').slice(0, 40) });
  const op = String(c?.op || '');
  if (!OPS[f.type].includes(op)) fail(400, 'report_condition_invalid', { field: f.label });
  if (['empty', 'not_empty'].includes(op)) return { field: f.key, op };
  if (f.type === 'text') {
    if (op === 'contains') { const value = text(c.value).slice(0, 80); if (!value) fail(400, 'report_condition_value_required', { field: f.label }); return { field: f.key, op, value }; }
    // a code is kept in the words the report shows ("debit_card" and "Debit card" are one value)
    const values = [...new Set((Array.isArray(c.values) ? c.values : [c.value]).map((v) => (f.code ? words(v) : text(v)).slice(0, 80)).filter(Boolean))].slice(0, 30);
    if (!values.length) fail(400, 'report_condition_value_required', { field: f.label });
    return { field: f.key, op, values };
  }
  const value = Number(c.value);
  if (c.value === '' || c.value === null || c.value === undefined || !Number.isFinite(value)) fail(400, 'report_condition_value_required', { field: f.label });
  return { field: f.key, op, value };
}

/** A definition as it is kept: every choice checked against the data set. Anything not offered is refused, not dropped in silence. */
export function cleanDefinition(b = {}) {
  const ds = DATASETS[String(b.dataset || '')] || fail(400, 'report_dataset_unknown');
  const byKey = new Map(ds.fields.map((f) => [f.key, f]));
  const title = String(b.title || '').replace(/\s+/g, ' ').trim();
  if (title.length < 3 || title.length > 80) fail(400, 'report_title_invalid', { min: 3, max: 80 });
  const group_name = String(b.group_name || '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Custom reports';
  const perm = String(b.perm || ds.perm);
  if (!rightsOf(ds).includes(perm)) fail(400, 'report_right_invalid');
  const s = b.spec && typeof b.spec === 'object' ? b.spec : {};
  const keys = (list, max, ok, code) => {
    const out = [];
    for (const k of Array.isArray(list) ? list : []) {
      const f = byKey.get(String(k)) || fail(400, 'report_field_unknown', { field: String(k).slice(0, 40) });
      if (!ok(f)) fail(400, code, { field: f.label });
      if (!out.includes(f.key)) out.push(f.key);
    }
    if (out.length > max) fail(400, 'report_too_many_choices', { max });
    return out;
  };
  const group = keys(s.group, 2, groupable, 'report_group_invalid');
  const columns = keys(s.columns, 30, () => true, 'report_field_unknown');
  if (!group.length && !columns.length) fail(400, 'report_columns_required');
  const measures = group.length ? keys(s.measures, 10, summable, 'report_measure_invalid') : [];
  const conditions = Array.isArray(s.where) ? s.where : [];
  if (conditions.length > 10) fail(400, 'report_too_many_choices', { max: 10 });
  const where = conditions.map((c) => cleanCondition(byKey, c));
  const filters = [];
  for (const k of Array.isArray(s.filters) ? s.filters : []) { if (!ds.filters.includes(String(k))) fail(400, 'report_filter_invalid'); if (!filters.includes(String(k))) filters.push(String(k)); }
  let sort = null;
  if (s.sort && s.sort.field) {
    const may = group.length ? [...group, 'n', ...measures] : columns;
    if (!may.includes(String(s.sort.field))) fail(400, 'report_sort_invalid');
    sort = { field: String(s.sort.field), dir: s.sort.dir === 'desc' ? 'desc' : 'asc' };
  }
  let limit = null;
  if (s.limit !== null && s.limit !== undefined && s.limit !== '') { limit = Math.floor(Number(s.limit)); if (!(limit >= 1 && limit <= 5000)) fail(400, 'report_limit_invalid', { max: 5000 }); }
  return { title, group_name, dataset: ds.id, perm, spec: { columns, group, measures, where, filters, sort, limit } };
}

/* ------------------------------------------------------------- running a built report */

function passes(byKey, where) {
  const tests = where.map((c) => {
    const f = byKey.get(c.field);
    if (!f) return () => true;                                   // a field the data set no longer has: the condition is void, never an error
    if (c.op === 'empty') return (l) => text(l[c.field]) === '';
    if (c.op === 'not_empty') return (l) => text(l[c.field]) !== '';
    if (f.type === 'text') {
      // the lines hold a code in words already (runCustom); a condition kept with the code itself still means the same
      if (c.op === 'contains') { const needle = (f.code ? c.value.replace(/_/g, ' ') : c.value).toLowerCase(); return (l) => text(l[c.field]).toLowerCase().includes(needle); }
      const set = new Set(c.values.map((v) => (f.code ? words(v) : v).toLowerCase()));
      return c.op === 'is' ? (l) => set.has(text(l[c.field]).toLowerCase()) : (l) => !set.has(text(l[c.field]).toLowerCase());
    }
    // money is compared to the paisa: 100.00 is not "more than 100"
    const v = c.value, eq = (n) => Math.abs(n - v) < 0.005;
    const test = { gt: (n) => n > v + 0.004, gte: (n) => n >= v - 0.004, lt: (n) => n < v - 0.004, lte: (n) => n <= v + 0.004, eq, ne: (n) => !eq(n) }[c.op];
    return test ? (l) => test(+l[c.field] || 0) : () => true;
  });
  return (l) => tests.every((t) => t(l));
}

/** The conditions of a report in words, for the line under its title. */
export function conditionsText(dataset, where = []) {
  const ds = DATASETS[dataset]; if (!ds) return '';
  const byKey = new Map(ds.fields.map((f) => [f.key, f]));
  return where.map((c) => { const f = byKey.get(c.field); if (!f) return ''; return `${f.label} ${OP_WORDS[c.op]}${c.values ? ` ${c.values.map((v) => (f.code ? words(v) : v)).join(' or ')}` : c.value !== undefined ? ` ${c.value}` : ''}`; }).filter(Boolean).join('; ');
}

const column = (f) => ({ key: f.key, label: f.label, type: f.type });
/** The label of a field inside a sentence: small letters, but a short form in capitals stays as it is ("OP / IP", "IP no", "GST %"). */
const inSentence = (label) => label.split(' ').map((w) => (w === w.toUpperCase() ? w : w.toLowerCase())).join(' ');
const kpi = (label, value, type = 'money') => ({ label, value, type });
function order(rows, sort, typeOf) {
  if (!sort) return rows;
  const num = ['money', 'number'].includes(typeOf(sort.field)), dir = sort.dir === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => dir * (num ? (+a[sort.field] || 0) - (+b[sort.field] || 0) : text(a[sort.field]).localeCompare(text(b[sort.field]), undefined, { numeric: true, sensitivity: 'base' })));
}

/** Run a definition for a period and the reader's filters: `{ subtitle, kpis, columns, rows, total }` for the report sheet. */
export function runCustom(def, q) {
  const ds = DATASETS[def.dataset] || fail(409, 'report_dataset_unknown');
  const spec = def.spec, byKey = new Map(ds.fields.map((f) => [f.key, f])), x = q.x || {};
  // the reading is given the period and only the filters this report shows its reader
  const rq = { from: q.from, to: q.to };
  for (const k of spec.filters) for (const key of FILTERS[k][1]) rq[key] = q[key];
  // a code (a stage, a status, a payer, a payment mode) is in words from here on: in conditions, groups, order, paper and files
  const coded = ds.fields.filter((f) => f.code).map((f) => f.key);
  const read = coded.length ? ds.rows(rq).map((l) => { const o = { ...l }; for (const k of coded) o[k] = words(o[k]); return o; }) : ds.rows(rq);
  let lines = read.filter(passes(byKey, spec.where));
  const only = conditionsText(ds.id, spec.where);
  const about = [`${ds.label}${ds.period ? `, ${ds.period}` : ', as it stands now'}.`, only ? `Only where ${only}.` : ''].filter(Boolean).join(' ');
  const group = spec.group.filter((k) => byKey.has(k)), measures = spec.measures.filter((k) => byKey.has(k));
  const gv = (l, k) => text(l[k]);
  const noPeriod = ds.period ? {} : { no_period: true };      // what stands now is not "from … to …" on the print

  if (!group.length || x.flat) {
    // every line — the report as built, or the list behind one line of its summary
    const narrowed = [];
    if (group.length) group.forEach((k, i) => { const want = [x.ga, x.gb][i]; if (want === undefined) return; const v = want === BLANK ? '' : String(want); lines = lines.filter((l) => gv(l, k) === v); narrowed.push(`${byKey.get(k).label}: ${v || 'not recorded'}`); });
    const cols = (spec.columns.length ? spec.columns : ds.defaults).filter((k) => byKey.has(k));
    lines = order(lines, group.length ? null : spec.sort, (k) => byKey.get(k)?.type);
    const found = lines.length;
    if (!group.length && spec.limit) lines = lines.slice(0, spec.limit);
    const total = cols.filter((k) => summable(byKey.get(k)));
    const sumOf = (k) => r2(lines.reduce((s, l) => s + (+l[k] || 0), 0));
    // a very long list is sent in part; its count and totals stay those of every line
    const cut = lines.length > MAX_LINES;
    const rows = (cut ? lines.slice(0, MAX_LINES) : lines).map((l) => { const r = {}; for (const k of cols) r[k] = l[k] ?? ''; for (const k of ['_bill_id', '_patient_id', '_receipt_id', '_voucher_id']) if (l[k]) r[k] = l[k]; return r; });
    // what the list was narrowed to is named with the filters of the print (`narrowed`, joined to `filters_text` by runDefinition)
    return { ...(narrowed.length ? { narrowed } : {}), subtitle: [about, found > lines.length ? `The first ${lines.length} of ${found} lines.` : '',
      cut ? `The first ${MAX_LINES} of ${lines.length} lines are shown; the totals are of all ${lines.length}. Choose a shorter period to see every line.` : ''].filter(Boolean).join(' '),
      kpis: [kpi(ds.unit, lines.length, 'number'), ...total.filter((k) => byKey.get(k).type === 'money').slice(0, 3).map((k) => kpi(byKey.get(k).label, sumOf(k)))],
      columns: cols.map((k) => column(byKey.get(k))), rows, total, ...(cut ? { totals: Object.fromEntries(total.map((k) => [k, sumOf(k)])) } : {}), ...noPeriod };
  }

  // one line a group, with how many lines it holds and the sums asked for
  const groups = new Map();
  for (const l of lines) {
    const vals = group.map((k) => gv(l, k)), key = JSON.stringify(vals);
    let g = groups.get(key);
    if (!g) groups.set(key, g = { vals, n: 0, sums: measures.map(() => 0) });
    g.n++; measures.forEach((m, i) => { g.sums[i] += +l[m] || 0; });
  }
  let rows = [...groups.values()].map((g) => {
    const r = { n: g.n, _g: g.vals };
    group.forEach((k, i) => { r[k] = g.vals[i] || (byKey.get(k).type === 'date' ? '' : 'Not recorded'); });
    measures.forEach((m, i) => { r[m] = r2(g.sums[i]); });
    return r;
  });
  const typeOf = (k) => (k === 'n' ? 'number' : byKey.get(k)?.type);
  rows = order(rows, spec.sort || { field: group[0], dir: 'asc' }, typeOf);
  const whole = rows;
  if (spec.limit) rows = rows.slice(0, spec.limit);
  return { subtitle: [about, `One line for each ${group.map((k) => inSentence(byKey.get(k).label)).join(' and ')}.`, spec.limit && whole.length > rows.length ? `The first ${rows.length} of ${whole.length} lines.` : ''].filter(Boolean).join(' '),
    kpis: [kpi(ds.unit, rows.reduce((s, r) => s + r.n, 0), 'number'), kpi('Lines', rows.length, 'number'), ...measures.filter((m) => byKey.get(m).type === 'money').slice(0, 2).map((m) => kpi(byKey.get(m).label, r2(rows.reduce((s, r) => s + r[m], 0))))],
    columns: [...group.map((k) => column(byKey.get(k))), { key: 'n', label: ds.unit, type: 'number' }, ...measures.map((m) => column(byKey.get(m)))], rows, total: ['n', ...measures], ...noPeriod };
}

/* ------------------------------------------------------------- the built reports, as the report centre sees them */

const parse = (row) => { let spec = {}; try { spec = JSON.parse(row.spec) || {}; } catch { spec = {}; } return { ...row, spec: { columns: [], group: [], measures: [], where: [], filters: [], sort: null, limit: null, ...spec } }; };
const idOf = (id) => { const m = /^custom_(\d{1,9})$/.exec(String(id || '')); return m ? +m[1] : 0; };
/** The name of the Excel and CSV files of a built report: its title in plain letters (its number when the title has none). */
const fileOf = (title, id) => String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || id;

/** A kept definition as a report of the catalogue: id `custom_<n>`, its group, its right, its filters, and how to run it. */
function asReport(row) {
  const def = parse(row), ds = DATASETS[def.dataset];
  if (!ds) return null;                                          // a data set that is gone: the report is simply not offered
  const id = `custom_${def.id}`;
  return { id, group: def.group_name, title: def.title, perm: rightsOf(ds).includes(def.perm) ? def.perm : 'admin.view', custom: true, dataset: ds.id,
    filters: [...(ds.period ? ['range'] : []), ...def.spec.filters.filter((k) => ds.filters.includes(k))],
    run: (q) => ({ ...runCustom(def, q), file: fileOf(def.title, id) }),
    // a line of a summary opens the same report as a list, narrowed to that line
    drill: def.spec.group.length ? (row, q) => {
      const vals = row._g; if (!Array.isArray(vals) || vals.some((v) => v === 'all')) return null;
      const query = { preset: 'custom', from: q.from, to: q.to, x_flat: 1 };
      for (const k of def.spec.filters) for (const key of FILTERS[k][1]) if (q[key]) query[key] = q[key];
      vals.forEach((v, i) => { query[i ? 'x_gb' : 'x_ga'] = v === '' ? BLANK : v; });
      return { list: { id, query, title: `${def.title} — ${vals.map((v) => v || 'not recorded').join(' · ')}`.slice(0, 140) } };
    } : null };
}
export const customReports = () => all('SELECT * FROM custom_reports WHERE active=1 ORDER BY group_name, title').map(asReport).filter(Boolean);
export function customReport(id) { const n = idOf(id); if (!n) return null; const row = get('SELECT * FROM custom_reports WHERE id=? AND active=1', n); return row ? asReport(row) : null; }
/**
 * A definition not yet kept, as a report that can be run once (the preview of the builder). Its builder reads it by the right
 * that lets that login read the data set, whichever circle the report is meant for.
 */
export function draftReport(clean, user) {
  const ds = DATASETS[clean.dataset];
  const perm = (user && ds && rightsOf(ds).find((p) => can(user, p))) || clean.perm;
  return asReport({ id: 0, active: 1, ...clean, perm, spec: JSON.stringify(clean.spec) });
}
/** Whether a data set is (still) offered. */
export const datasetKnown = (id) => Object.hasOwn(DATASETS, String(id || ''));
/**
 * The kept definitions, for the builder screen. A login that looks at administration sees every one; a login that only
 * builds sees those of the data sets it may read. `may_open` says whether this login can read the report in the report
 * centre, `may_edit` whether it may change, switch off or remove it.
 */
export function builtList(user) {
  const every = can(user, 'admin.view'), builds = mayBuild(user);
  return all(`SELECT c.*, cu.name created_by_name, uu.name updated_by_name FROM custom_reports c LEFT JOIN users cu ON cu.id=c.created_by LEFT JOIN users uu ON uu.id=c.updated_by ORDER BY c.active DESC, c.group_name, c.title`)
    .filter((row) => every || mayBuildFrom(user, row.dataset))
    .map((row) => { const def = parse(row), ds = DATASETS[def.dataset], rep = asReport(row); return { ...def, report_id: `custom_${def.id}`, dataset_label: ds?.label || def.dataset, desk: ds?.desk || '', right_label: RIGHTS[def.perm] || def.perm,
      may_open: !!def.active && !!rep && can(user, rep.perm),
      // a report whose data set is gone can still be removed by an administrator
      may_edit: builds && (ds ? mayBuildFrom(user, def.dataset) : can(user, 'admin.write')),
      shape: def.spec.group.length ? `Summary by ${def.spec.group.map((k) => ds?.fields.find((f) => f.key === k)?.label || k).join(' and ')}` : `List, ${def.spec.columns.length} columns`,
      only: conditionsText(def.dataset, def.spec.where) }; });
}
