/**
 * Every hospital setting in one place: where it shows in Admin → Settings, its type, default and the values
 * it may take. The settings screen is drawn from this list and PATCH /settings refuses anything not on it,
 * so a setting can never be saved with a value the code does not understand.
 *
 * type: text | textarea | bool | int | enum | url | secret | list
 * group: the Settings tab it appears on. `mode: true` keys belong to the Hospital operating mode screen.
 */
export const SETTING_GROUPS = [
  ['hospital', 'Hospital & branding'],
  ['op', 'Outpatient & clinical'],
  ['billing', 'Billing & payers'],
  ['lab', 'Laboratory & reports'],
  ['pharmacy', 'Pharmacy & stock'],
  ['messages', 'Messages & integrations'],
  ['reports', 'Reports'],
  ['security', 'Security & sign-in'],
  ['system', 'System, backups & numbering'],
];

const T = (key, group, label, hint = '', extra = {}) => ({ key, group, type: 'text', label, hint, def: '', ...extra });
const B = (key, group, label, hint, def = '0', extra = {}) => ({ key, group, type: 'bool', label, hint, def, ...extra });
const I = (key, group, label, hint, def, min, max, extra = {}) => ({ key, group, type: 'int', label, hint, def: String(def), min, max, ...extra });
const E = (key, group, label, hint, def, options, extra = {}) => ({ key, group, type: 'enum', label, hint, def, options, ...extra });

const MSG_HINT = 'Placeholders are filled in when the message is sent ({call} becomes " or call <hospital phone>" when a phone is set). Leave empty to use the standard wording shown.';

export const SETTINGS = [
  /* ---------------------------------------------------------------- hospital & branding */
  T('hospital_name', 'hospital', 'Hospital name', 'Printed on every bill, report and message.', { def: 'MGM Multi-Speciality Hospital', required: true, max: 120 }),
  T('hospital_short', 'hospital', 'Short name / product label', '', { def: 'MGM HMS', max: 40 }),
  T('campus', 'hospital', 'Hospital location', '', { max: 120 }),
  T('phone', 'hospital', 'Telephone', 'Printed on bills and used in patient messages.', { max: 60 }),
  T('email', 'hospital', 'Hospital e-mail', 'Printed on lab reports.', { max: 120, pattern: /^$|^[^\s@]+@[^\s@]+\.[^\s@]+$/ }),
  { ...T('website', 'hospital', 'Website', 'Printed on lab reports, e.g. https://mgmhospitals.in', { max: 200 }), type: 'url' },
  T('hospital_city', 'hospital', 'Hospital city', 'Default city when registering a patient.', { max: 80 }),
  T('hospital_state', 'hospital', 'Hospital state', 'Default state for new patients and suppliers; decides same-state or other-state GST on a GRN.', { max: 80 }),
  { ...T('address', 'hospital', 'Address', 'Printed on every bill, receipt and report.', { max: 400 }), type: 'textarea', wide: true },
  T('gstin', 'hospital', 'GSTIN', '15 characters, printed on tax invoices.', { max: 15, pattern: /^$|^[0-9A-Z]{15}$/i }),
  T('nabh_no', 'hospital', 'NABH accreditation number', '', { max: 60 }),
  T('drug_license', 'hospital', 'Pharmacy drug licence number', 'Printed on bills and reports when provided.', { max: 120 }),
  E('print_header', 'hospital', 'Header on printed bills, receipts and reports', 'Letterhead: hospital name, address, phone, GSTIN and the logo. Banner: the uploaded letterhead banner image across the top.', 'letterhead', [['letterhead', 'Text letterhead with logo'], ['banner', 'Uploaded banner image']]),
  E('ui_theme', 'hospital', 'Screen colours', 'The look every desk sees. Changing it does not touch any data.', 'calm', [['calm', 'Calm blue'], ['maroon', 'MGM maroon']]),
  { ...T('admission_form_terms', 'hospital', 'Admission form: declaration signed by the patient / attendant', 'One point on each line; the points are numbered on the printed admission form. Leave empty to print no declaration.', { max: 3000,
    def: 'I agree to the admission of the patient named above and to the examination, tests, nursing care and treatment advised by the doctors of this hospital.\nThe room or bed rent and the other hospital charges have been explained to me. I agree to pay the advances asked for during the stay and to clear the bill before discharge.\nA separate consent will be taken for any operation, procedure, anaesthesia or blood transfusion.\nThe hospital is not responsible for money, jewellery, mobile phones or other valuables kept with the patient or the attendant.\nI will follow the hospital rules on visiting hours, attendants, cleanliness and safety.\nThe details given above are correct.' }), type: 'textarea', wide: true },
  { ...T('estimate_form_terms', 'hospital', 'Estimate: note printed under the total', 'One paragraph on each line. Printed on every in-patient estimate above the signatures.', { max: 2000,
    def: 'This is only an estimate. The final bill may vary; changes will be explained by the IP administrator.\nI / We have understood the estimation details in an understandable language and undertake to deposit the estimated cost before surgery / procedure.' }), type: 'textarea', wide: true },

  /* ---------------------------------------------------------------- outpatient & clinical */
  B('op_auto_bill', 'op', 'Raise the consultation bill at registration', 'Reception opens the visit and the OP bill together. Off: the charge must be raised by hand.', '1'),
  B('free_visit_requires_approval', 'op', 'A free visit needs administrator approval', 'Free visits are an explicit, reasoned, approved decision recorded against the visit.', '1'),
  B('gate_doctor_on_payment', 'op', 'Hold the doctor queue until the fee is settled', 'A patient is not callable until the consultation fee is paid, waived or approved free. Emergency is never held.', '1'),
  B('gate_doctor_on_vitals', 'op', 'Hold the doctor queue until vitals are recorded', 'A patient is not callable until the nursing station has recorded observations.', '1'),
  B('vitals_strict', 'op', 'Strict vitals: no doctor call without vitals (all modes)', 'On: every OP patient is observed before the doctor and “Send directly to doctor” is not offered.', '1'),
  B('op_direct_doctor_option', 'op', 'Offer “Send directly to doctor” at OP fee collection', 'Ticked in the fee dialog, the visit skips the vitals queue.', '1'),
  E('token_reset', 'op', 'Token numbering', '', 'daily', [['daily', 'Restart every day, for each doctor'], ['never', 'Continue numbering for each doctor']]),
  B('discharge_requires_clearance', 'op', 'Discharge needs doctor clearance', 'With the doctor portal on, a patient is discharged only after the doctor clinically clears them (LAMA / DAMA / death / absconded are never held).', '1'),

  /* ---------------------------------------------------------------- billing & payers */
  B('require_digital_reference', 'billing', 'Require the transaction ID for UPI, card, bank transfer and cheque', 'Makes day-end matching with bank and UPI statements possible.', '1'),
  E('release_op_rule', 'billing', 'When an outpatient lab / imaging test may start', 'Inpatient tests always go on the running IP bill; emergency tests always start at once.', 'payment', [['payment', 'After payment or approval'], ['immediate', 'Straight away — bill afterwards']]),
  I('second_person_above', 'billing', 'Second person needed above (₹)', 'An expense or visiting-doctor adjustment above this amount is approved by someone other than the person who entered it; a manual journal above it is posted by an administrator or owner. 0 = off.', 25000, 0, 1000000000),
  B('payer_change_requires_approval', 'billing', 'Payer changes need Insurance desk approval', 'Off: reception changes the payer directly (money already received stays guarded).', '0'),
  B('scheme_checklist_required', 'billing', 'Aarogyasri cases need the full checklist before approval', 'Scheme card no., eligibility proof, package and pre-auth no. must be recorded first.', '1'),
  B('aarogyasri_ipd_only', 'billing', 'Aarogyasri only for inpatient admissions', 'Register and bill OP as self-pay; convert the admission after scheme approval.', '1'),
  { ...T('payer_auto_approve', 'billing', 'Payer types approved automatically', 'Comma-separated from: insurance, aarogyasri, corporate, trust. Their cases open approved.', { def: 'corporate,trust' }), type: 'list', options: ['insurance', 'aarogyasri', 'corporate', 'trust'] },

  /* ---------------------------------------------------------------- laboratory & reports */
  B('lab_label_auto', 'lab', 'Print the sample label automatically at collection', 'Off: staff press Label when they want one. The Label button is always available.', '0'),
  T('lab_head_name', 'lab', 'Laboratory head (signs reports)', 'Printed under the signature on every lab report.', { max: 120 }),
  { ...T('lab_report_disclaimer', 'lab', 'Lab report footer / disclaimer', 'Printed at the foot of every lab report.', { max: 2000 }), type: 'textarea', wide: true },
  B('report_qr_download', 'lab', 'Patients may open and download released reports through the QR', 'Off: the QR only says the report must be collected. Only verified results are ever shown.', '1'),
  I('report_qr_retention_days', 'lab', 'Keep the report QR link working for (days)', 'Counted from release; afterwards the link shows "expired".', 90, 1, 3650),

  /* ---------------------------------------------------------------- pharmacy & stock */
  B('manual_stock_adjust', 'pharmacy', 'Allow single-batch stock adjustment', 'Damage, expiry, loss or count correction on one batch. The Excel bulk count always works.', '1'),
  I('stock_gain_limit', 'pharmacy', 'Upward stock correction without the in-charge (₹)', 'A correction that adds stock worth more than this (at purchase rate) needs the right "Approve stock requests". 0 = every upward correction needs it.', 500, 0, 1000000000),
  B('pharmacy_due_approval', 'pharmacy', 'Pharmacy due bills need approval', 'Off: the pharmacy desk can leave a bill as due with a reason. On: only a manager or approver can.', '0'),
  B('transfer_self_approve', 'pharmacy', 'The requester may approve their own stock transfer', 'For a pharmacy run by one in-charge. Every step stays in the audit trail.', '1'),
  B('transfer_one_step', 'pharmacy', 'One approval completes a stock transfer', 'On: Approve — or an emergency transfer, with a reason — issues the stock and receives it in the other store in the same step. Off: issue and receipt are separate steps, for a store that hands goods over and has them counted on arrival.', '1'),
  I('counter_hold_minutes', 'pharmacy', 'Stock on an open bill is kept for (minutes)', 'A medicine put on a bill at a dispensing counter is offered to no other counter until that bill is completed, held or cancelled. A bill nobody has touched for this long gives its stock back; it is checked again when it is completed.', 30, 1, 240),
  B('schedule_h_requires_rx', 'pharmacy', 'Schedule H / H1 / X need a prescription at the counter', 'The prescribing doctor or the paper prescription reference is required.', '1'),
  I('price_alert_high_pct', 'pharmacy', 'Price-rise alert at (%)', 'A GRN rate this much above the last purchase raises a price alert.', 10, 1, 100),
  I('price_alert_escalate_hours', 'pharmacy', 'Escalate an unacknowledged price alert after (hours)', '', 24, 1, 720),

  /* ---------------------------------------------------------------- messages & integrations */
  { ...T('sms_gateway_url', 'messages', 'SMS / WhatsApp gateway URL', 'From your provider, with {mobile} and {message}, e.g. https://provider.example/send?to={mobile}&text={message}. Empty: send by WhatsApp by hand from Patient Messages.', { max: 1000, admin: true }), type: 'url', wide: true, placeholders: ['{mobile}', '{message}'] },
  E('sms_gateway_method', 'messages', 'Gateway method', 'POST sends JSON {mobile, message}.', 'GET', [['GET', 'GET'], ['POST', 'POST']], { admin: true }),
  { ...T('sms_gateway_header', 'messages', 'Gateway header (optional)', 'e.g. Authorization: Bearer your-api-key. Stored hidden; only administrators can change it.', { max: 1000, admin: true }), type: 'secret' },
  I('sms_max_attempts', 'messages', 'Tries before a message is marked failed', '', 3, 1, 10),
  B('reminders_enabled', 'messages', 'Send daily reminders', 'Appointments booked for tomorrow, and patients with an open balance (at most once a week each).', '0'),
  I('reminder_hour', 'messages', 'Send daily reminders at (hour, 24-hour clock)', '', 18, 7, 21),
  { ...T('msg_tpl_report', 'messages', 'Text — report ready', MSG_HINT, { max: 600 }), type: 'textarea', wide: true, placeholders: ['{patient}', '{test}', '{order_no}', '{hospital}', '{phone}'],
    sample: 'Dear {patient}, your {test} report ({order_no}) is ready. Please collect it or consult your doctor.' },
  { ...T('msg_tpl_bill_due', 'messages', 'Text — due on one bill (Remind button)', MSG_HINT, { max: 600 }), type: 'textarea', wide: true, placeholders: ['{patient}', '{amount}', '{bill_no}', '{hospital}', '{counter}', '{phone}', '{call}'],
    sample: 'Dear {patient}, an amount of Rs {amount} is due on bill {bill_no} at {hospital}. Please pay at the {counter} counter{call}. Thank you.' },
  { ...T('msg_tpl_due_reminder', 'messages', 'Text — daily due reminder', MSG_HINT, { max: 600 }), type: 'textarea', wide: true, placeholders: ['{patient}', '{amount}', '{bills}', '{hospital}', '{phone}', '{call}'],
    sample: 'Dear {patient}, an amount of Rs {amount} is due at {hospital}. Please pay at the reception counter{call}. Thank you.' },
  { ...T('msg_tpl_appt_reminder', 'messages', 'Text — appointment reminder', MSG_HINT, { max: 600 }), type: 'textarea', wide: true, placeholders: ['{patient}', '{doctor}', '{time}', '{hospital}', '{phone}', '{call}'],
    sample: 'Dear {patient}, a reminder of your appointment with {doctor} tomorrow at {time}, {hospital}. To change it, please contact the reception{call}.' },
  T('whisper_dir', 'messages', 'Counselling transcription folder (whisper.cpp)', 'Folder holding bin/Release/whisper-cli.exe and models/. Empty: the whisper folder beside the HMS.', { max: 400, admin: true, wide: true }),
  T('whisper_model', 'messages', 'Transcription model file', 'File name inside models/, e.g. ggml-small.bin (bigger models are slower but more accurate).', { def: 'ggml-small.bin', max: 120, admin: true, pattern: /^[\w.-]+\.bin$/ }),
  B('cloud_enabled', 'messages', 'Connect a cloud for report QR links', 'Off: the QR points at this server (hospital network). On: at the cloud address below.', '0'),
  { ...T('cloud_base_url', 'messages', 'Cloud address', 'e.g. https://reports.yourhospital.in — needed only when the cloud is on.', { max: 300 }), type: 'url' },

  /* ---------------------------------------------------------------- security & sign-in */
  I('session_idle_minutes', 'security', 'Sign staff out after inactivity (minutes)', 'A desk left idle this long must sign in again. 0 = never (not recommended).', 720, 0, 10080),
  I('login_max_attempts', 'security', 'Wrong passwords before sign-in is paused', 'Counted per user name and per computer.', 8, 3, 50),
  I('login_lock_minutes', 'security', 'Pause sign-in for (minutes)', '', 10, 1, 1440),
  I('session_max_hours', 'security', 'Sign in again after (hours)', 'However busy the desk, a session ends this long after sign-in. 0 = no limit.', 720, 0, 8760),
  I('password_min_length', 'security', 'Minimum password length', 'Applies whenever a password is set or changed; existing passwords keep working.', 6, 4, 64),
  I('portal_session_hours', 'security', 'Patient portal: stay signed in for (hours)', '', 12, 1, 168),
  I('portal_max_fails', 'security', 'Patient portal: wrong PINs before the account locks', '', 5, 3, 20),
  I('portal_lock_minutes', 'security', 'Patient portal: lock for (minutes)', '', 15, 1, 1440),
  I('portal_otp_minutes', 'security', 'Patient portal: sign-in code valid for (minutes)', '', 10, 2, 60),

  /* ---------------------------------------------------------------- system */
  I('backup_keep', 'system', 'Daily backups to keep', 'The oldest automatic backups beyond this number are removed. Manual backups are never removed.', 30, 3, 365),
  T('backup_dir', 'system', 'Backup folder', 'Full path, ideally another drive (e.g. E:\\HMS-backups). Empty: data\\backups. Must be writable by the HMS.', { max: 400, admin: true, wide: true }),
  B('sync_queue_enabled', 'system', 'Queue changes for cloud sync', 'Off (default): nothing is queued. On: each change waits in the sync queue for a cloud receiver.', '0'),
  T('lan_ip', 'system', 'LAN address of this server', 'What other desks connect to, e.g. 192.168.1.20:4300.', { max: 80 }),
  T('cloud_endpoint', 'system', 'Cloud receiver reference', 'Reference only; records remain queued until a receiver is set up.', { max: 300 }),

  /* ---------------------------------------------------------------- operating mode (own screen, Hospital Admin only) */
  ...['workflow_doctor', 'workflow_lab', 'workflow_pharmacy', 'dept_entry_enabled', 'duplicate_order_guard'].map((key) => ({ key, group: 'mode', type: 'mode', mode: true })),
];

export const SETTING_BY_KEY = new Map(SETTINGS.map((s) => [s.key, s]));

/** Normalise and check one value. Returns the string to store, or throws {key, reason}. */
export function validateSetting(key, raw) {
  const s = SETTING_BY_KEY.get(key);
  if (!s) throw { key, reason: 'unknown_setting' };
  if (s.type === 'mode') return String(raw ?? '');
  let v = raw === null || raw === undefined ? '' : String(raw);
  if (s.type !== 'textarea') v = v.trim();
  if (s.type === 'bool') { if (!['0', '1', 'true', 'false', 'on', ''].includes(v)) throw { key, reason: 'must_be_on_or_off' }; return ['1', 'true', 'on'].includes(v) ? '1' : '0'; }
  if (s.type === 'int') {
    if (v === '') return s.def;
    if (!/^-?\d+$/.test(v)) throw { key, reason: 'must_be_a_whole_number' };
    const n = +v; if (n < s.min || n > s.max) throw { key, reason: `must_be_between_${s.min}_and_${s.max}` };
    return String(n);
  }
  if (s.type === 'enum') { if (!s.options.some(([o]) => o === v)) throw { key, reason: 'not_an_allowed_choice' }; return v; }
  if (s.type === 'list') {
    const parts = v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    const bad = parts.find((x) => !s.options.includes(x)); if (bad) throw { key, reason: `unknown_choice_${bad}` };
    return [...new Set(parts)].join(',');
  }
  if (s.max && v.length > s.max) throw { key, reason: `longer_than_${s.max}_characters` };
  if (s.required && !v) throw { key, reason: 'required' };
  if (s.type === 'url' && v) {
    let u; try { u = new URL(v.replace(/\{(mobile|message)\}/g, 'x')); } catch { throw { key, reason: 'not_a_web_address' }; }
    if (!['http:', 'https:'].includes(u.protocol)) throw { key, reason: 'must_start_with_http_or_https' };
  }
  if (s.key === 'sms_gateway_url' && v && !v.includes('{mobile}')) throw { key, reason: 'needs_{mobile}_placeholder' };
  if (s.key === 'sms_gateway_header' && v && !v.includes(':')) throw { key, reason: 'write_it_as_Name: value' };
  if (s.pattern && !s.pattern.test(v)) throw { key, reason: 'wrong_format' };
  return v;
}

/** Public description for the settings screen (patterns become plain text). */
export const settingsSchema = () => ({
  groups: SETTING_GROUPS,
  settings: SETTINGS.filter((s) => !s.mode).map(({ pattern, ...s }) => s),
});

/** Fill a message template: {name} placeholders; an empty template falls back to the standard wording. */
export function fillTemplate(template, sample, values) {
  const t = String(template || '').trim() || sample;
  return t.replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k] ?? '') : m)).replace(/\s+([.,])/g, '$1').trim();
}
