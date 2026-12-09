/**
 * Report builder — reports an administrator puts together on a screen, without code (Administration › Report Builder).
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
 * A data set belongs to a desk: the reception data sets never read a pharmacy bill and the pharmacy data sets never read
 * a reception bill, so a built report cannot show a desk what its own reports would not. Who may open a built report is
 * the right of its data set, or a narrower circle the administrator picks (RIGHTS).
 */
import { all, get } from './db.js';
import { fail } from './lib.js';
import { can } from './auth.js';
import { chargeLines, SERVICE_CATEGORIES } from './report-mgm.js';
import { pharmacySaleLines } from './report-defs.js';
import { tagReceiptRows, MODE_LABEL } from './payments.js';
import { receiptDeskSql } from './receipt-desk.js';

const r2 = (v) => Math.round((+v || 0) * 100) / 100;
const text = (v) => (v === null || v === undefined ? '' : String(v)).trim();
/**
 * A code kept in a table, in the words a reader knows: a payment mode or a payer by its name (MODE_LABEL of payments.js),
 * the few codes that are short forms by theirs, anything else with spaces and a capital ("services_pending" → "Services
 * pending"). A list of codes ("cash,upi") is worded one by one; words already written stay as they are.
 */
const CODE_WORDS = { followup: 'Follow-up', in_consult: 'In consultation', lama: 'LAMA', dama: 'DAMA', daycare: 'Day care' };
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
};
/** Who may open a built report: the right of its data set, or one of the narrower circles. */
export const RIGHTS = { 'reports.reception': 'Logins with reception reports', 'reports.pharmacy': 'Logins with pharmacy reports',
  'reports.view': 'Logins with the report centre (management)', 'finance.view': 'Logins with accounts', 'admin.view': 'Administrators only' };
const NARROWER = ['reports.view', 'finance.view', 'admin.view'];
export const rightsOf = (ds) => [ds.perm, ...NARROWER];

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
const VISIT_OF_BILL = "CASE WHEN b.bill_type='IP' OR e.kind='IP' THEN 'IP' ELSE 'OP' END";
const and = (w) => w.map((c) => `AND ${c}`).join(' ');
const likePatient = (w, a, q, name = 'p.name', id = 'p.uhid') => { if (q.patient) { w.push(`(${name} LIKE ? OR ${id} LIKE ?)`); a.push(`%${q.patient}%`, `%${q.patient}%`); } };

/* ------------------------------------------------------------- the data sets */

const DATASETS = {
  visits: {
    label: 'Visits', unit: 'Visits', perm: 'reports.reception', period: 'by visit date',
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
    label: 'Patients registered', unit: 'Patients', perm: 'reports.reception', period: 'by the day of registration',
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
    label: 'In-patient stays', unit: 'Stays', perm: 'reports.reception', period: 'by the day of admission',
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
    label: 'Bills', unit: 'Bills', perm: 'reports.reception', period: 'by bill date',
    hint: 'One line a bill of the reception desks: OP, lab, scan, procedure and in-patient bills. Cancelled bills are left out; pharmacy bills are in “Pharmacy sale lines”.',
    filters: ['doctor', 'biller', 'encounter_type', 'category', 'patient'], defaults: ['bill_date', 'bill_no', 'uhid', 'patient', 'bill_type', 'doctor', 'gross', 'discount', 'total', 'paid', 'balance', 'status'],
    fields: [D('bill_date', 'Bill date'), DT('created_at', 'Billed at'), T('month', 'Month'), T('bill_no', 'Bill no'), T('bill_type', 'Bill type', { values: BILL_TYPES }),
      T('visit', 'OP / IP', { values: ['OP', 'IP'] }), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('mobile', 'Mobile'), C('category', 'Patient category', { values: PAYER }), T('doctor', 'Doctor', { values: DOCTORS }),
      T('department', 'Department', { values: DEPARTMENTS }), T('billed_by', 'Billed by', { values: USERS }), M('gross', 'Gross'), M('discount', 'Discount'), M('total', 'Net'), M('paid', 'Paid'), M('covered', 'Payer'),
      M('free', 'Free'), M('balance', 'Due'), C('status', 'Status', { values: held('bills', 'status', "AND status<>'cancelled'") }), T('discount_reason', 'Discount reason'), C('modes', 'Paid by')],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.doctor_id) { w.push('coalesce(b.doctor_id, e.doctor_id)=?'); a.push(q.doctor_id); }
      if (q.user_id) { w.push('b.created_by=?'); a.push(q.user_id); }
      if (q.encounter_type) { w.push(`${VISIT_OF_BILL}=?`); a.push(q.encounter_type); }
      if (q.category) { w.push("coalesce(b.payer_type,'self')=?"); a.push(q.category); }
      likePatient(w, a, q);
      return all(`SELECT b.id _bill_id, p.id _patient_id, b.bill_date, b.created_at, substr(b.bill_date,1,7) month, b.bill_no, b.bill_type, ${VISIT_OF_BILL} visit, p.uhid, p.name patient, coalesce(p.mobile,'') mobile,
          coalesce(b.payer_type,'self') category, coalesce(d.name,'') doctor, coalesce(dp.name,'') department, coalesce(u.name,'') billed_by, round(b.total + b.discount,2) gross, b.discount, b.total, b.paid,
          b.covered_amount covered, b.waived_amount free, b.balance, b.status, coalesce(b.discount_reason,'') discount_reason,
          coalesce((SELECT group_concat(DISTINCT x.mode) FROM payments x WHERE x.bill_id=b.id AND x.cancelled=0 AND x.amount>0),'') modes
        FROM bills b JOIN patients p ON p.id=b.patient_id LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN users d ON d.id=coalesce(b.doctor_id, e.doctor_id)
          LEFT JOIN departments dp ON dp.id=coalesce(e.department_id, d.department_id) LEFT JOIN users u ON u.id=b.created_by
        WHERE b.bill_type<>'PHARM' AND b.status<>'cancelled' AND b.bill_date BETWEEN ? AND ? ${and(w)} ORDER BY b.id`, ...a);
    },
  },

  charges: {
    label: 'Charge lines', unit: 'Charge lines', perm: 'reports.reception', period: 'by bill date',
    hint: 'One line a charge on a bill of the reception desks — every consultation, test, scan, procedure, bed day and other service — with its category, doctor, who referred and who billed. The same lines as the category-wise report.',
    filters: ['doctor', 'biller', 'encounter_type', 'svc_category', 'referral'], defaults: ['at', 'uhid', 'patient', 'visit', 'bill_no', 'category', 'service', 'qty', 'doctor', 'amount'],
    fields: [DT('at', 'Bill date and time'), D('day', 'Bill date'), T('month', 'Month'), T('bill_no', 'Bill no'), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('visit', 'OP / IP', { values: ['OP', 'IP'] }),
      T('category', 'Category', { values: () => SERVICE_CATEGORIES }), T('service', 'Service'), N('qty', 'Qty'), M('amount', 'Amount'), T('doctor', 'Doctor', { values: DOCTORS }), T('referred_by', 'Referred by'),
      T('billed_by', 'Billed by', { values: USERS }), T('disc', 'Discount given', { values: ['YES', 'No'] })],
    rows(q) { return chargeLines({ ...q, x: {} }).map((l) => ({ ...l, day: String(l.at || '').slice(0, 10), month: String(l.at || '').slice(0, 7) })); },
  },

  receipts: {
    label: 'Receipts', unit: 'Receipts', perm: 'reports.reception', period: 'by the day the money was received',
    hint: 'One line a receipt of the reception desks: advances, payments and refunds (a refund is in minus). Cancelled receipts are left out; pharmacy receipts are not in it.',
    filters: ['cashier', 'mode', 'encounter_type', 'patient'], defaults: ['pay_date', 'receipt_no', 'uhid', 'patient', 'bill_no', 'kind', 'mode', 'amount', 'received_by'],
    fields: [D('pay_date', 'Paid date'), DT('created_at', 'Received at'), T('month', 'Month'), T('receipt_no', 'Receipt no'), T('bill_no', 'Bill no'), T('bill_type', 'Bill type', { values: BILL_TYPES }),
      T('visit', 'OP / IP', { values: ['OP', 'IP'] }), T('uhid', 'Patient id'), T('patient', 'Patient name'), T('kind', 'Receipt type', { values: ['Advance', 'Payment', 'Refund'] }), C('mode', 'Payment mode', { values: MODES }),
      T('reference', 'Reference'), M('amount', 'Amount'), T('received_by', 'Received by', { values: USERS }), T('counter', 'Counter')],
    rows(q) {
      const w = [], a = [q.from, q.to];
      if (q.user_id) { w.push('pm.received_by=?'); a.push(q.user_id); }
      if (q.mode) { w.push('pm.mode=?'); a.push(q.mode); }
      if (q.encounter_type) { w.push(`${VISIT_OF_BILL}=?`); a.push(q.encounter_type); }
      likePatient(w, a, q);
      const rows = all(`SELECT pm.id, pm.bill_id, pm.id _receipt_id, b.id _bill_id, p.id _patient_id, pm.pay_date, pm.created_at, substr(pm.pay_date,1,7) month, pm.receipt_no, b.bill_no, b.bill_type, ${VISIT_OF_BILL} visit,
          p.uhid, p.name patient, pm.mode, coalesce(pm.transaction_id, pm.reference, '') reference, pm.amount, coalesce(u.name,'') received_by, coalesce(c.name,'') counter
        FROM payments pm JOIN bills b ON b.id=pm.bill_id JOIN patients p ON p.id=pm.patient_id LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN users u ON u.id=pm.received_by LEFT JOIN counters c ON c.id=pm.counter_id
        WHERE pm.cancelled=0 AND ${receiptDeskSql('pm', 'b')}='reception' AND pm.pay_date BETWEEN ? AND ? ${and(w)} ORDER BY pm.id`, ...a);
      const KIND = { advance: 'Advance', payment: 'Payment', refund: 'Refund' };
      return tagReceiptRows(rows).map((r) => ({ ...r, kind: KIND[r.kind] || 'Payment' }));
    },
  },

  pharmacy_lines: {
    label: 'Pharmacy sale lines', unit: 'Item lines', perm: 'reports.pharmacy', period: 'by the day of the sale',
    hint: 'One line an item sold or issued by the pharmacy, with batch, store, tax and who sold it. A return is a line in minus. The same lines as the pharmacy sales report.',
    filters: ['store', 'doctor', 'biller', 'encounter_type', 'patient'], defaults: ['at', 'bill_no', 'uhid', 'patient', 'visit', 'item', 'batch_no', 'qty', 'rate', 'tax', 'net', 'ordered_by'],
    fields: [DT('at', 'Order date and time'), D('day', 'Order date'), T('month', 'Month'), T('bill_no', 'Order no'), T('uhid', 'Patient id'), T('patient', 'Customer name'), T('visit', 'Service type', { values: ['OP', 'IP'] }),
      T('file_id', 'File id'), T('doctor', 'Doctor', { values: DOCTORS }), T('kind', 'Sale or return', { values: ['Sale', 'Return'] }), T('item', 'Item'), T('batch_no', 'Batch'), D('expiry', 'Expiry'), T('store', 'Store', { values: STORES }),
      N('qty', 'Qty'), M('rate', 'Rate', { sum: false }), M('billed', 'Billed amount'), M('discount', 'Discount amount'), N('gst_pct', 'GST %', { sum: false }), M('tax', 'Tax'), M('net', 'Net amount'), T('mode', 'Payment mode'),
      T('ordered_by', 'Ordered by', { values: USERS })],
    rows(q) { return pharmacySaleLines(q).map((l) => ({ ...l, day: l.d, month: String(l.d || '').slice(0, 7), kind: l.is_return ? 'Return' : 'Sale', batch_no: l.batch_no || '', expiry: l.expiry || '', _bill_id: l.bid, _patient_id: l.patient_id })); },
  },

  stock: {
    label: 'Medicine stock now', unit: 'Batches', perm: 'reports.pharmacy', period: null,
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
};
for (const [id, ds] of Object.entries(DATASETS)) ds.id = id;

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

/** Everything the builder screen offers: the data sets with their fields, filters and rights. No SQL leaves the server. */
export function builderMeta() {
  return {
    datasets: Object.values(DATASETS).map((ds) => ({ id: ds.id, label: ds.label, unit: ds.unit, hint: ds.hint, period: ds.period, defaults: ds.defaults,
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
    const rows = (cut ? lines.slice(0, MAX_LINES) : lines).map((l) => { const r = {}; for (const k of cols) r[k] = l[k] ?? ''; for (const k of ['_bill_id', '_patient_id', '_receipt_id']) if (l[k]) r[k] = l[k]; return r; });
    return { subtitle: [about, narrowed.length ? `Showing only ${narrowed.join(' · ')}.` : '', found > lines.length ? `The first ${lines.length} of ${found} lines.` : '',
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
  return { id, group: def.group_name, title: def.title, perm: rightsOf(ds).includes(def.perm) ? def.perm : 'admin.view', custom: true,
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
/** A definition not yet kept, as a report that can be run once (the preview of the builder). */
export function draftReport(clean) { return asReport({ id: 0, active: 1, ...clean, spec: JSON.stringify(clean.spec) }); }
/** Every kept definition, for the builder screen; `may_open` says whether this login can read the report in the report centre. */
export function builtList(user) {
  return all(`SELECT c.*, cu.name created_by_name, uu.name updated_by_name FROM custom_reports c LEFT JOIN users cu ON cu.id=c.created_by LEFT JOIN users uu ON uu.id=c.updated_by ORDER BY c.active DESC, c.group_name, c.title`)
    .map((row) => { const def = parse(row), ds = DATASETS[def.dataset], rep = asReport(row); return { ...def, report_id: `custom_${def.id}`, dataset_label: ds?.label || def.dataset, right_label: RIGHTS[def.perm] || def.perm,
      may_open: !!def.active && !!rep && can(user, rep.perm),
      shape: def.spec.group.length ? `Summary by ${def.spec.group.map((k) => ds?.fields.find((f) => f.key === k)?.label || k).join(' and ')}` : `List, ${def.spec.columns.length} columns`,
      only: conditionsText(def.dataset, def.spec.where) }; });
}
