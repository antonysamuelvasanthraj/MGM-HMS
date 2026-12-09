import { Router } from 'express';
import {
  h, fail, all, get, one, insert, update, nextNo, today, where, emit, patientCard, num,
  nowIso, personName, genderOf, dateField, oneOf,
} from '../lib.js';
import { requireAuth, requirePerm, can } from '../auth.js';
import { collectionPolicy } from '../collection-policy.js';
import { tagReceiptRows } from '../payments.js';
import { admissionForUser } from '../admission-access.js';
import { billScope } from './billing.js';
import { referralFields } from './referrals.js';
import { mergeEdit } from '../edit-merge.js';
import { openVisitsForPayer } from '../payer-convert.js';
import {visitBillingCategory} from '../payer-context.js';
import { stayAccount, scopeSeesStay, currentStayId, bedPath } from '../stay-account.js';

/** A payer picked from the master sets the patient's payer name and category; self pay clears it. */
const PATIENT_PAYER_TYPES = ['self', 'credit', 'insurance', 'tpa', 'aarogyasri', 'corporate', 'trust'];
function payerFields(b) {
  const type = oneOf(b.payer_type, PATIENT_PAYER_TYPES, { fallback: 'self', code: 'payer_type_invalid' });
  if (type === 'self') return { payer_type: 'self', payer_id: null, payer_name: null };
  const py = b.payer_id ? get('SELECT * FROM payers WHERE id=?', num(b.payer_id)) : null;
  if (b.payer_id && !py) fail(400, 'payer_not_found');
  return { payer_type: type, payer_id: py?.id || null, payer_name: py?.name || b.payer_name || null };
}

export const patients = Router();

patients.get('/', requirePerm('patient.view'), h((req) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(num(req.query.limit, 50), 300);
  const like = `%${q}%`;
  const extra = [];
  const args = [];
  if (q) { extra.push('(uhid LIKE ? OR name LIKE ? OR mobile LIKE ? OR abha LIKE ?)'); args.push(like, like, like, like); }
  if (req.query.gender) { extra.push('gender = ?'); args.push(req.query.gender); }
  if (req.query.payer) { extra.push('payer_type = ?'); args.push(req.query.payer); }
  if (req.query.created === 'today') extra.push(`date(created_at) = date('now','localtime')`);
  if(req.query.activity==='today')extra.push(`(date(p.created_at)=date('now','localtime') OR EXISTS(SELECT 1 FROM encounters e WHERE e.patient_id=p.id AND e.visit_date=date('now','localtime')) OR EXISTS(SELECT 1 FROM bills b WHERE b.patient_id=p.id AND b.bill_date=date('now','localtime')) OR EXISTS(SELECT 1 FROM admissions a WHERE a.patient_id=p.id AND a.status<>'discharged'))`);
  const sql = `SELECT p.*,
      (SELECT max(visit_date) FROM encounters e WHERE e.patient_id=p.id) AS last_visit,
      (SELECT count(*) FROM encounters e WHERE e.patient_id=p.id) AS visit_count,
      (SELECT coalesce(sum(balance),0) FROM bills b WHERE b.patient_id=p.id AND b.status IN ('unpaid','partial')) AS outstanding,
      (SELECT count(*) FROM allergies a WHERE a.patient_id=p.id) AS allergy_count
    FROM patients p ${extra.length ? 'WHERE ' + extra.join(' AND ') : ''}
    ORDER BY ${q ? 'p.name' : 'p.id DESC'} LIMIT ?`;
  return { rows: all(sql, ...args, limit), total: one(`SELECT count(*) FROM patients p ${extra.length ? 'WHERE ' + extra.join(' AND ') : ''}`, ...args) };
}));

patients.get('/stats', requirePerm('patient.view'), h(() => ({
  total: one('SELECT count(*) FROM patients') || 0,
  today: one(`SELECT count(*) FROM patients WHERE date(created_at)=date('now','localtime')`) || 0,
  month: one(`SELECT count(*) FROM patients WHERE strftime('%Y-%m',created_at)=strftime('%Y-%m','now')`) || 0,
  insured: one("SELECT count(*) FROM patients WHERE payer_type<>'self'") || 0,
  with_abha: one('SELECT count(*) FROM patients WHERE abha IS NOT NULL') || 0,
})));

patients.get('/:id/billing-context', requirePerm('patient.view'), h((req) => {
 const p=patientCard(+req.params.id);if(!p)fail(404,'patient_not_found');
 const a=get("SELECT id,ip_no,encounter_id,financial_category FROM admissions WHERE patient_id=? AND status<>'discharged' ORDER BY id DESC LIMIT 1",p.id);
 const e=req.query.encounter_id?get('SELECT id,kind,encounter_no FROM encounters WHERE id=? AND patient_id=?',+req.query.encounter_id,p.id):a?get('SELECT id,kind,encounter_no FROM encounters WHERE id=?',a.encounter_id):get("SELECT id,kind,encounter_no FROM encounters WHERE patient_id=? AND kind<>'IP' AND date(visit_date)=date('now','localtime') AND stage<>'cancelled' ORDER BY id DESC LIMIT 1",p.id);   // a stay that ended today is not the present visit
 if(req.query.encounter_id&&!e)fail(404,'visit_not_found');
 const c=req.query.encounter_id?e:a||e||p,claim=e?get("SELECT payer_type,payer_id FROM insurance_claims WHERE patient_id=? AND encounter_id=? AND status<>'rejected' ORDER BY id DESC LIMIT 1",p.id,e.id):null;
 // The admission the shown visit belongs to. Reading only `a` meant that asking for an explicit
 // encounter — which the collection window always does — skipped the admission and fell through to the
 // patient's registration category, so an inpatient moved to credit still read "Self-pay" beside their
 // own credit bill.
 const adm=c===a?a:(e?get("SELECT id,financial_category FROM admissions WHERE encounter_id=? AND status<>'discharged' ORDER BY id DESC LIMIT 1",e.id):null);
 const py=(claim?.payer_id||p.payer_id)?get('SELECT name FROM payers WHERE id=?',claim?.payer_id||p.payer_id):null;
 const bills=all("SELECT * FROM bills WHERE patient_id=? AND status<>'cancelled'",p.id).map(b=>({...b,...collectionPolicy(b)}));
 const summary={billed:0,patient_due:0,payer_due:0,patient_received:0,payer_received:0,waived:0};
 for(const b of bills){summary.billed+=b.total;summary.patient_due+=b.patient_due;summary.payer_due+=b.payer_pending+b.payer_receivable;summary.patient_received+=b.paid;summary.waived+=b.waived_amount;}
 summary.payer_received=one("SELECT coalesce(sum(s.settled_amount),0) FROM bill_settlements s JOIN bills b ON b.id=s.bill_id WHERE b.patient_id=? AND b.status<>'cancelled' AND s.status<>'cancelled' AND s.mode NOT IN ('free','due')",p.id)||0;
 const currentClaim=e?get("SELECT c.id,c.status approval_status,pk.name package_name FROM insurance_claims c LEFT JOIN packages pk ON pk.id=c.package_id WHERE c.patient_id=? AND c.encounter_id=? AND c.status<>'rejected' ORDER BY c.id DESC LIMIT 1",p.id,e.id):null;
 const assigned=e?get("SELECT pk.name package_name FROM package_assignments pa JOIN packages pk ON pk.id=pa.package_id WHERE pa.encounter_id=? AND pa.status='active' ORDER BY pa.id DESC LIMIT 1",e.id):null;
 const result={patient_id:p.id,encounter_id:e?.id || null,payer_id:claim?.payer_id || p.payer_id || null,care_type:c===a?'IP':e?.kind||'NONE',visit_no:c===a?a.ip_no:e?.encounter_no||null,payer_type:visitBillingCategory(p.id,e?.id || null),payer_name:py?.name||p.payer_name||null,outstanding:p.outstanding||0,...summary,package_name:currentClaim?.package_name||assigned?.package_name||null,approval_status:currentClaim?.approval_status||'not_applicable',treatment_status:e?get('SELECT stage FROM encounters WHERE id=?',e.id)?.stage:'no_active_visit'}; if(billScope(req.user)===null)for(const key of [...Object.keys(summary),'outstanding'])delete result[key];return result;
}));

/**
 * The running bill of a stay, for the patient record: every bed and room with its charge, theatre cases, every line
 * as it was added, advances / payments / refunds and what is owed. Without admission_id it is the stay the patient is
 * in now ({ admission: null } when not admitted). Only logins that may read in-patient bills get it.
 */
patients.get('/:id/stay-account', requirePerm('patient.view'), h((req) => {
  const id = +req.params.id;
  if (!get('SELECT id FROM patients WHERE id=?', id)) fail(404, 'patient_not_found');
  const scope = billScope(req.user);
  if (!scopeSeesStay(scope)) fail(403, 'forbidden', { need: 'billing.view' });
  const wanted = req.query.admission_id !== undefined && req.query.admission_id !== '' ? num(req.query.admission_id, -1) : currentStayId(id);
  if (!wanted) return { admission: null };
  // an admission of another patient is not found here, whoever asks
  if (!get('SELECT id FROM admissions WHERE id=? AND patient_id=?', wanted, id)) fail(404, 'admission_not_found');
  return { ...stayAccount(wanted, { scope }), patient: get('SELECT id, name, uhid FROM patients WHERE id=?', id) };
}));

patients.get('/:id', requirePerm('patient.view'), h((req) => {
  const p = patientCard(+req.params.id);
  if (!p) fail(404, 'patient_not_found');
  return p;
}));

patients.get('/:id/timeline', requirePerm('patient.view'), h((req) => {
  const id = +req.params.id;
  const patient = patientCard(id);
  if (!patient) fail(404,'patient_not_found');
  const scope=billScope(req.user), clinical=can(req.user,'patient.clinical');
  const access={counselling:can(req.user,'counsel.view')||can(req.user,'counsel.write')||can(req.user,'counsel.review'),clinical,financial:scope!==null,stay_account:scopeSeesStay(scope),orders:can(req.user,'order.view')||can(req.user,'lab.view')||can(req.user,'imaging.view'),prescriptions:clinical||can(req.user,'pharmacy.view')||can(req.user,'op.register'),vitals:clinical||can(req.user,'vitals.view')||can(req.user,'vitals.record'),admissions:can(req.user,'ipd.view')||can(req.user,'pharmacy.dispense'),certificates:can(req.user,'certificate.view'),claims:can(req.user,'insurance.view')};
  const encounters = all(
    `SELECT e.*, u.name AS doctor_name, d.name AS dept_name,
            (SELECT diagnosis FROM consultations c WHERE c.encounter_id=e.id ORDER BY c.id DESC LIMIT 1) AS diagnosis
       FROM encounters e LEFT JOIN users u ON u.id=e.doctor_id
       LEFT JOIN departments d ON d.id=e.department_id
      WHERE e.patient_id=? ORDER BY e.opened_at DESC LIMIT 100`, id);
  const result = {
    patient,
    ward_replacements:clinical||can(req.user,'pharmacy.view')?all(`SELECT r.id,r.replacement_no,r.location,r.status,r.recorded_at,
      (SELECT group_concat(m.name||' / batch '||b.batch_no||' / expiry '||b.expiry||' / used '||u.qty,'; ') FROM ward_replacement_usage u JOIN medicine_batches b ON b.id=u.batch_id JOIN medicines m ON m.id=b.medicine_id WHERE u.replacement_id=r.id) used,
      (SELECT group_concat(bl.bill_no||' / batch '||b.batch_no||' / expiry '||b.expiry||' / supplied '||s.qty||' / received '||s.received_qty,'; ') FROM ward_replacement_supply s JOIN bill_items i ON i.id=s.bill_item_id JOIN bills bl ON bl.id=i.bill_id JOIN medicine_batches b ON b.id=i.batch_id WHERE s.replacement_id=r.id) replacement
      FROM ward_replacements r WHERE r.patient_id=? ORDER BY r.id DESC`,id):[],
    encounters,
    admissions: all(`SELECT a.*, b.bed_no, w.name ward_name, u.name consultant
                       FROM admissions a LEFT JOIN beds b ON b.id=a.bed_id
                       LEFT JOIN wards w ON w.id=b.ward_id LEFT JOIN users u ON u.id=a.consultant_id
                      WHERE a.patient_id=? ORDER BY a.admitted_at DESC`, id),
    bills: all(`SELECT b.*, (SELECT u.name FROM users u WHERE u.id=b.doctor_id) doctor_name, (SELECT e.encounter_no FROM encounters e WHERE e.id=b.encounter_id) encounter_no,
      (SELECT group_concat(DISTINCT i.category) FROM bill_items i WHERE i.bill_id=b.id) categories, (SELECT coalesce(sum(i.discount),0) FROM bill_items i WHERE i.bill_id=b.id AND i.waiver_of IS NULL) line_discount FROM bills b WHERE b.patient_id=? ORDER BY b.bill_date DESC,b.created_at DESC,b.id DESC LIMIT 60`, id).map(b => ({...b,...collectionPolicy(b)})),
    payments: tagReceiptRows(all(`SELECT p.*, u.name AS received_by_name FROM payments p LEFT JOIN users u ON u.id=p.received_by
                    WHERE p.patient_id=? ORDER BY p.pay_date DESC,p.created_at DESC,p.id DESC LIMIT 60`, id)),
    orders: all(`SELECT o.*, u.name AS ordered_by_name FROM orders o LEFT JOIN users u ON u.id=o.ordered_by
                  WHERE o.patient_id=? ORDER BY o.id DESC LIMIT 80`, id),
    consultations: all(`SELECT c.*, u.name AS doctor_name FROM consultations c LEFT JOIN users u ON u.id=c.doctor_id
                         WHERE c.patient_id=? ORDER BY c.id DESC LIMIT 40`, id),
    prescriptions: all(`SELECT r.*, u.name AS doctor_name,
                          (SELECT count(*) FROM prescription_items i WHERE i.prescription_id=r.id) AS item_count
                          FROM prescriptions r LEFT JOIN users u ON u.id=r.doctor_id
                         WHERE r.patient_id=? ORDER BY r.id DESC LIMIT 40`, id),
    vitals: all(`SELECT * FROM vitals WHERE patient_id=? ORDER BY recorded_at DESC LIMIT 40`, id),
    certificates: all('SELECT * FROM certificates WHERE patient_id=? ORDER BY id DESC', id),
    claims: all('SELECT * FROM insurance_claims WHERE patient_id=? ORDER BY id DESC', id),
    counselling: can(req.user, 'counsel.view') || can(req.user, 'counsel.write') || can(req.user, 'counsel.review')
      ? all(`SELECT c.id, c.session_no, c.topic, c.status, c.consent_given, c.consent_by, c.consent_relation, c.created_at, c.summary_json, c.reviewed_at, c.amended,
          c.recording_path IS NOT NULL has_recording, d.name doctor_name, r.name reviewed_by_name FROM counselling_sessions c LEFT JOIN users d ON d.id=c.doctor_id
          LEFT JOIN users r ON r.id=c.reviewed_by WHERE c.patient_id=? ORDER BY c.id DESC`, id) : [],
  };
  result.access=access;
  // the stay the patient is in now: the record shows its running bill to the logins that may read in-patient bills
  result.current_stay_id=access.stay_account?currentStayId(id):null;
  result.pharmacy_pending_bills=access.financial ? all("SELECT id,bill_no,bill_date,total,paid,balance,status,payer_type,claim_id FROM bills WHERE patient_id=? AND bill_type='PHARM' AND status IN ('unpaid','partial') AND balance>0.005 ORDER BY bill_date DESC,id DESC",id).map(b=>({...b,...collectionPolicy(b)})) : [];
  result.pharmacy_pending_bills=result.pharmacy_pending_bills.filter(b=>b.patient_due>0.005);
  result.pharmacy_bills=access.financial ? all("SELECT id,bill_no,bill_date,total,paid,balance,status,payer_type,claim_id FROM bills WHERE patient_id=? AND bill_type='PHARM' ORDER BY bill_date DESC,id DESC",id).map(b=>({...b,...collectionPolicy(b)})) : [];
  if(!clinical){result.consultations=[];for(const encounter of encounters)delete encounter.diagnosis;}
  if(!access.financial){result.bills=[];result.payments=[];delete result.patient.outstanding;}
  else if(scope){
    const allowed=new Set(all(`SELECT b.id FROM bills b WHERE b.patient_id=? AND (${scope})`,id).map(b=>b.id));
    result.bills=result.bills.filter(b=>allowed.has(b.id));result.payments=result.payments.filter(p=>allowed.has(p.bill_id));
  }
  if(!access.orders)result.orders=[];
  else if(!can(req.user,'order.view'))result.orders=result.orders.filter(o=>(o.category==='lab'&&can(req.user,'lab.view'))||(o.category==='imaging'&&can(req.user,'imaging.view')));
  if(!access.prescriptions)result.prescriptions=[];
  if(!access.vitals)result.vitals=[];
  if(!access.admissions)result.admissions=[];
  // every bed and room of each stay, in order (no money): the ward reads where the patient has been
  else result.admissions=result.admissions.map(admission => ({...admissionForUser(admission, req.user),bed_path:bedPath(admission.id)}));
  if(!access.certificates)result.certificates=[];
  if(!access.claims)result.claims=[];
  return result;
}));

/** Duplicate guard — reception must reuse a UHID rather than mint a new one. */
/** The 10 digits of a mobile however it was typed (+91, 0, spaces, dashes), for comparing. */
const mobileKey = (m) => String(m || '').replace(/\D/g, '').slice(-10);
/** Records that are probably this person: same mobile and same first name. */
function likelySame(name, mobile) {
  const key = mobileKey(mobile), first = String(name || '').trim().split(/\s+/)[0]?.toLowerCase();
  if (key.length !== 10 || !first) return [];
  return all(`SELECT id, uhid, name, gender, age_years, mobile FROM patients WHERE merged_into IS NULL AND substr(replace(replace(replace(mobile,' ',''),'-',''),'+',''), -10)=?`, key)
    .filter((p) => String(p.name || '').trim().split(/\s+/)[0]?.toLowerCase() === first);
}

patients.get('/check/duplicate', requirePerm('patient.view'), h((req) => {
  const { name = '' } = req.query, mobile = mobileKey(req.query.mobile), age = req.query.age;
  const rows = all(
    `SELECT id, uhid, name, gender, age_years, mobile, city,
            (SELECT max(visit_date) FROM encounters e WHERE e.patient_id=patients.id) last_visit
       FROM patients
      WHERE merged_into IS NULL AND ((? <> '' AND substr(replace(replace(replace(mobile,' ',''),'-',''),'+',''), -10) = ?) OR (? <> '' AND name LIKE ? AND (? = 0 OR abs(coalesce(age_years,0) - ?) <= 3)))
      LIMIT 10`, mobile, mobile, name.trim(), `%${name.trim()}%`, num(age, 0), num(age, 0));
  return { matches: rows };
}));

/**
 * Contact and identity fields as the hospital can use them: an Indian mobile stored as 10 digits
 * (+91 / 0 / spaces / dashes removed), age 0–120, 6-digit PIN, 14-digit ABHA, a plausible email.
 * Blank optional fields stay blank — an unknown emergency patient may have none.
 */
export function cleanPatientFields(b) {
  for (const k of ['mobile', 'alt_mobile', 'kin_mobile']) if (k in b && b[k] !== null && String(b[k]).trim() !== '') {
    const digits = String(b[k]).replace(/[\s().-]/g, '').replace(/^\+?91(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, '');
    if (!/^[6-9]\d{9}$/.test(digits)) fail(400, k + '_invalid', { hint: '10-digit Indian mobile number' });
    b[k] = digits;
  }
  if ('age_years' in b && b.age_years !== null && b.age_years !== '' && !(Number(b.age_years) >= 0 && Number(b.age_years) <= 120)) fail(400, 'age_invalid');
  if ('pincode' in b && String(b.pincode || '').trim() && !/^\d{6}$/.test(String(b.pincode).trim())) fail(400, 'pincode_invalid');
  if ('abha' in b && String(b.abha || '').trim()) { const a = String(b.abha).replace(/[\s-]/g, ''); if (!/^\d{14}$/.test(a)) fail(400, 'abha_invalid'); b.abha = a; }
  if ('email' in b && String(b.email || '').trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email).trim())) fail(400, 'email_invalid');
  return b;
}

const TEXT_LIMITS = { title: 20, marital: 30, occupation: 80, address: 300, city: 80, district: 80, state: 80,
  kin_name: 120, kin_relation: 60, policy_no: 60, notes: 2000, payer_name: 120 };
const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];
const blank = (v) => v === undefined || v === null || String(v).trim() === '';

/**
 * Who the patient is, as typed, checked in place: a real name, Male / Female / Other, a date of birth that has
 * happened, an age in whole years, and short text where text is expected. With { create } a name, a gender and
 * an age (or a date of birth, which gives the age) are required.
 */
export function identityFields(b, { create = false } = {}) {
  if (create || 'name' in b) b.name = personName(b.name);
  if (create || 'gender' in b) b.gender = genderOf(b.gender) || fail(400, 'gender_required');
  if ('dob' in b) {
    b.dob = dateField(b.dob, { code: 'dob_invalid', future: false });
    if (b.dob && b.dob < `${+today().slice(0, 4) - 125}${today().slice(4)}`) fail(400, 'dob_invalid');
  }
  for (const k of ['age_years', 'age_months']) if (k in b) {
    if (blank(b[k])) { b[k] = k === 'age_months' ? 0 : null; continue; }
    const v = Number(b[k]);
    if (!Number.isInteger(v) || v < 0 || v > (k === 'age_years' ? 120 : 11)) fail(400, 'age_invalid');
    b[k] = v;
  }
  if (create && blank(b.age_years)) {
    if (!b.dob) fail(400, 'age_required');
    // a date of birth alone gives the age
    const t = today();
    const months = Math.max(0, (+t.slice(0, 4) - +b.dob.slice(0, 4)) * 12 + (+t.slice(5, 7) - +b.dob.slice(5, 7)) - (t.slice(8) < b.dob.slice(8) ? 1 : 0));
    b.age_years = Math.floor(months / 12);
    if (blank(b.age_months)) b.age_months = months % 12;
  }
  if ('blood_group' in b) b.blood_group = blank(b.blood_group) ? null : oneOf(String(b.blood_group).trim().toUpperCase(), BLOOD_GROUPS, { code: 'blood_group_invalid' });
  if ('aadhaar_last4' in b && !blank(b.aadhaar_last4)) {
    if (!/^\d{4}$/.test(String(b.aadhaar_last4).trim())) fail(400, 'aadhaar_last4_invalid');
    b.aadhaar_last4 = String(b.aadhaar_last4).trim();
  }
  for (const [k, max] of Object.entries(TEXT_LIMITS)) if (k in b && b[k] !== null && b[k] !== undefined) {
    if (typeof b[k] === 'object') fail(400, 'text_expected', { fields: [k.replace(/_/g, ' ')] });
    b[k] = String(b[k]).trim().slice(0, max);
  }
  return b;
}

/** One allergy as typed: the substance is required, the severity is one of three words. */
function allergyRow(a) {
  const substance = a && typeof a.substance !== 'object' ? String(a.substance ?? '').trim().slice(0, 120) : '';
  if (!substance) fail(400, 'substance_required');
  return { substance, reaction: blank(a.reaction) || typeof a.reaction === 'object' ? null : String(a.reaction).trim().slice(0, 300),
    severity: oneOf(a.severity, ['mild', 'moderate', 'severe'], { fallback: 'moderate', code: 'severity_invalid' }) };
}

patients.post('/', requirePerm('patient.create'), h((req) => {
  const b = cleanPatientFields(identityFields(req.body && typeof req.body === 'object' ? req.body : {}, { create: true }));
  // one person, one UHID for life: the same mobile and first name is almost always a returning patient
  if (!b.confirm_new_patient) { const same = likelySame(b.name, b.mobile); if (same.length) fail(409, 'possible_duplicate', { matches: same }); }
  const allergies = Array.isArray(b.allergies) ? b.allergies.slice(0, 30).map(allergyRow) : [];
  // the UHID is always the hospital's next number, never one a request carries
  const uhid = nextNo('uhid');
  const id = insert('patients', {
    uhid, title: b.title, name: b.name, gender: b.gender,
    dob: b.dob || null, age_years: num(b.age_years, null), age_months: num(b.age_months, 0),
    mobile: b.mobile, alt_mobile: b.alt_mobile, email: b.email,
    blood_group: b.blood_group, marital: b.marital, occupation: b.occupation,
    address: b.address, city: b.city || 'Hyderabad', district: b.district,
    state: b.state || 'Telangana', pincode: b.pincode,
    aadhaar_last4: b.aadhaar_last4, abha: b.abha,
    kin_name: b.kin_name, kin_relation: b.kin_relation, kin_mobile: b.kin_mobile,
    ...payerFields(b), policy_no: b.policy_no,
    vip: b.vip ? 1 : 0, notes: b.notes,
    created_by: req.user.id,
    ...referralFields(b), pregnant: b.pregnant === true || b.pregnant === 1 || b.pregnant === '1' ? 1 : 0,
  });
  for (const a of allergies) insert('allergies', { patient_id: id, ...a, recorded_by: req.user.id });
  const p = patientCard(id);
  emit(req, {
    topics: ['patients'], event: 'patient.created', data: p,
    action: 'patient.create', entity: 'patients', entityId: id, detail: { uhid, name: p.name },
  });
  return p;
}));

/** The details of a patient in the words of the edit window, for the "changed by someone else" question. */
const PATIENT_LABELS = { name: 'Name', age_years: 'Age', age_months: 'Age (months)', dob: 'Date of birth', mobile: 'Mobile', alt_mobile: 'Alternate mobile',
  blood_group: 'Blood group', address: 'Address', city: 'City', abha: 'ABHA', kin_name: 'Next of kin', kin_relation: 'Relationship', kin_mobile: 'Kin mobile',
  payer_type: 'Payer', payer_id: 'Payer / TPA', payer_name: 'Payer / TPA', policy_no: 'Policy / card no.', pregnant: 'Pregnant',
  referral_doctor_id: 'Referring doctor', referral_hospital_id: 'Referring hospital', referral_reason: 'Referral reason', referral_remarks: 'Referral remarks' };
const PAYER_WORDS = { self: 'Self pay', credit: 'Credit', insurance: 'Insurance / TPA', tpa: 'Insurance / TPA', aarogyasri: 'Aarogyasri', scheme: 'Aarogyasri', corporate: 'Corporate', trust: 'Trust' };
function patientWords(field, v) {
  if (field === 'payer_type') return PAYER_WORDS[v] || null;
  if (field === 'pregnant') return [1, '1', true].includes(v) ? 'Yes' : 'No';
  if (field === 'payer_id') return v ? get('SELECT name FROM payers WHERE id=?', num(v))?.name : 'None';
  if (field === 'referral_doctor_id' || field === 'referral_hospital_id') return v ? get('SELECT name FROM referral_sources WHERE id=?', num(v))?.name : 'None';
  return null;
}

patients.patch('/:id', requirePerm('patient.edit'), h((req) => {
  const id = +req.params.id;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const old = get('SELECT * FROM patients WHERE id=?', id);
  if (!old) fail(404, 'patient_not_found');
  const allowed = ['title', 'name', 'gender', 'dob', 'age_years', 'age_months', 'mobile', 'alt_mobile',
    'email', 'blood_group', 'marital', 'occupation', 'address', 'city', 'district', 'state',
    'pincode', 'aadhaar_last4', 'abha', 'kin_name', 'kin_relation', 'kin_mobile',
    'payer_type', 'payer_name', 'policy_no', 'vip', 'notes'];
  // two counters with this record open: what the other saved meanwhile is kept, and the save is refused only
  // when both changed the same detail (the edit window then asks whose value stays)
  mergeEdit(req, old, { entity: 'patients', entityId: id, action: 'patient.update', labels: PATIENT_LABELS, words: patientWords,
    fields: [...allowed, 'payer_id', 'pregnant', 'referral_doctor_id', 'referral_hospital_id', 'referral_reason', 'referral_remarks'] });
  const patch = {};
  Object.assign(patch, referralFields(body));
  if ('pregnant' in body) {
    if (!can(req.user, 'patient.clinical') && !can(req.user, 'patient.edit')) fail(403, 'forbidden');
    patch.pregnant = body.pregnant === true || body.pregnant === 1 || body.pregnant === '1' ? 1 : 0;
  }
  cleanPatientFields(identityFields(body));
  for (const k of allowed) if (k in body) patch[k] = k === 'vip' ? (body.vip === true || body.vip === 1 || body.vip === '1' ? 1 : 0) : body[k];
  if ('payer_id' in body || 'payer_type' in body) {
    const current = { payer_type: old.payer_type, payer_name: old.payer_name, payer_id: old.payer_id };
    Object.assign(patch, payerFields(Object.assign({}, current, body)));
  }
  // a record that has an age keeps one: the age and the date of birth are not both wiped
  const after = { ...old, ...patch };
  if ((old.age_years !== null || old.dob) && blank(after.age_years) && !after.dob) fail(400, 'age_required');
  // a temporary ER record given its real name is no longer temporary
  if (old.temporary === 1 && patch.name && !/^Unidentified/i.test(String(patch.name))) patch.temporary = 0;
  patch.updated_at = nowIso();
  update('patients', id, patch);
  const p = patientCard(id);
  const changed = Object.keys(patch).filter((k) => k !== 'updated_at' && String(old[k] ?? '') !== String(patch[k] ?? ''));
  // The record's payer applies to new visits. Open visits keep theirs until changed with "Change payer"
  // (which guards money already received) — say so instead of leaving the old payer silently.
  if (changed.some((k) => ['payer_type', 'payer_id'].includes(k))) p.payer_open_visits = openVisitsForPayer(id);
  emit(req, {
    topics: ['patients', `patient:${id}`], event: 'patient.updated', data: { id },
    action: 'patient.update', entity: 'patients', entityId: id,
    detail: { before: Object.fromEntries(changed.map((k) => [k, old[k]])), after: Object.fromEntries(changed.map((k) => [k, patch[k]])),
      reason: String(body.reason || '').trim().slice(0, 300) || 'Patient details updated' },
  });
  return p;
}));

patients.post('/:id/allergies', requirePerm('patient.clinical'), h((req) => {
  const id = +req.params.id;
  if (!get('SELECT id FROM patients WHERE id=?', id)) fail(404, 'patient_not_found');
  const a = allergyRow(req.body || {});
  insert('allergies', { patient_id: id, ...a, recorded_by: req.user.id });
  const p = patientCard(id);
  emit(req, {
    topics: ['patients', `patient:${id}`], event: 'patient.updated', data: p,
    action: 'allergy.add', entity: 'allergies', entityId: id, detail: a,
  });
  return p;
}));

patients.delete('/:id/allergies/:aid', requirePerm('patient.clinical'), h((req) => {
  const id = +req.params.id;
  const before = get('SELECT substance, reaction, severity FROM allergies WHERE id=? AND patient_id=?', +req.params.aid, id);
  if (!before) fail(404, 'allergy_not_found');
  get('DELETE FROM allergies WHERE id=? AND patient_id=?', +req.params.aid, id);
  const p = patientCard(id);
  emit(req, { topics: ['patients', `patient:${id}`], event: 'patient.updated', data: p,
    action: 'allergy.remove', entity: 'allergies', entityId: +req.params.aid, detail: { before } });
  return p;
}));

patients.post('/:id/problems', requirePerm('patient.clinical'), h((req) => {
  const id = +req.params.id;
  if (!get('SELECT id FROM patients WHERE id=?', id)) fail(404, 'patient_not_found');
  const b = req.body || {};
  const label = typeof b.label === 'object' ? '' : String(b.label ?? '').trim().slice(0, 500);
  if (!label) fail(400, 'problem_required');
  const row = { label, code: blank(b.code) || typeof b.code === 'object' ? null : String(b.code).trim().slice(0, 40),
    status: oneOf(b.status, ['active', 'resolved', 'chronic'], { fallback: 'active', code: 'problem_status_invalid' }),
    onset: dateField(b.onset, { code: 'onset_invalid', future: false }) };
  insert('problems', { patient_id: id, ...row });
  const p = patientCard(id);
  emit(req, { topics: [`patient:${id}`], event: 'patient.updated', data: p,
    action: 'problem.add', entity: 'problems', entityId: id, detail: row });
  return p;
}));
