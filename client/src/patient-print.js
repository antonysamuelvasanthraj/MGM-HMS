import { printedReference } from './lab-print.js';
import {api,esc,money,fmtDateTime,printDocument,state,toast} from './views/_kit.js';
import { brandUrl } from './ui.js';
const printStyle=`<style>body{font-family:Arial,sans-serif;color:#172b4d;line-height:1.45}h1{font-size:20px;font-weight:700;margin:10px 0 5px}h2{font-size:16px;font-weight:700;margin:20px 0 10px;padding-bottom:6px;border-bottom:2px solid #881d2c}h3{font-size:14px;font-weight:700;margin:14px 0 6px}p{margin:7px 0}thead{background:#f1f4f8}th{font-weight:700}section{margin:16px 0}table{margin:10px 0}td:nth-last-child(-n+3){font-variant-numeric:tabular-nums}.stay-summary{border:1px solid #cbd5e1;background:#f8fafc;padding:12px;margin:16px 0}</style>`;

const header=(patient)=>`${printStyle}<img src="${brandUrl('banner')}" alt="" style="width:100%;max-width:760px;height:auto"><p style="margin-top:4px">${esc(state.meta.settings.address||'')} · ${esc(state.meta.settings.phone||'')}</p><p>${esc(patient.patient_name)} · ${esc(patient.uhid)} · ${esc(patient.ip_no||'')}</p>`;
// Bills, receipts and the in-patient stay bill are laid out in bill-print.js — one sheet for every money paper.
export { mergeLines, mergedNote, mergedDate } from './bill-print.js';
export async function printPatientPrescription(patientId,rxId){
 const rows=await api.get(`/prescriptions?patient_id=${patientId}`),r=rows.find(x=>x.id===+rxId);
 if(!r){toast('Prescription not found','warning');return;}
 printDocument(`Prescription — ${r.patient_name}`,header(r)+`<h2>Prescription</h2><p>${fmtDateTime(r.created_at)} · ${esc(r.doctor_name)} · ${esc(r.encounter_no||'')} · ${esc(r.status)}</p><table style="width:100%;border-collapse:collapse"><thead><tr><th>Medicine</th><th>Dose / route</th><th>Frequency</th><th>Days</th><th>Qty</th><th>Dispensed / Remaining</th><th>Instructions</th></tr></thead><tbody>${r.items.map(i=>`<tr><td>${esc(i.drug)}</td><td>${esc(i.dose||'')} ${esc(i.route||'')}</td><td>${esc(i.frequency||'')}</td><td>${i.duration_days||''}</td><td>${i.qty||''}</td><td>${i.dispensed_qty||0} / ${Math.max(0,(i.qty||0)-(i.dispensed_qty||0))}</td><td>${esc(i.instructions||'')}</td></tr>`).join('')}</tbody></table><p>${esc(r.notes||'')}</p><p>All prescribed medicines are listed. Remaining quantities may be purchased outside. Substitutions require doctor approval.</p><p>Doctor signature: __________________</p>`);
}
export async function printStay(id,includeClinical=false){
 const d=await api.get(`/ipd/admissions/${id}/print-pack`),a=d.admission;
 // the stay bill is the same sheet as every other bill: every line, advances apart, every receipt one by one
 const {stayDoc,fitPaper,sheetReady}=await import('./bill-print.js');
 const doc=stayDoc(d);
 await sheetReady(doc.html);   // the letterhead logo is in place before the paper is chosen
 const c=includeClinical?d.clinical:null;
 const diagnosticHTML=c?(c.diagnostics||[]).map(o=>`<section style="page-break-inside:avoid"><h3>${esc(o.order_no)} · ${esc(o.label)} · ${esc(o.status)}</h3>${o.results.length?`<table style="width:100%"><thead><tr><th>Parameter</th><th>Result</th><th>Flag</th><th>Biological reference</th></tr></thead><tbody>${o.results.map(r=>`<tr><td>${esc(r.name)}</td><td>${esc(r.value)}</td><td>${esc(r.flag||'')}</td><td>${esc(printedReference(r))}</td></tr>`).join('')}</tbody></table>`:''}${o.reports.map(r=>`<p>${esc(r.status)} · ${r.signed_at?fmtDateTime(r.signed_at):'Not signed'}</p><p style="white-space:pre-wrap">${esc(r.technique||'')}\n${esc(r.findings||'')}\n${esc(r.impression||'')}\n${esc(r.advice||'')}</p>`).join('')}</section>`).join(''):'';
 printDocument(c?`Discharge documents — ${a.ip_no}`:doc.title,`${doc.html}${c?printStyle:''}${c?`<section style="page-break-before:always"><h2>Current diagnosis & clinical discharge record</h2><p>Summary status: ${esc(c.summary_status||'Not signed')}</p><p><b>Diagnosis:</b> ${esc(c.diagnosis||'Not recorded')}</p><div style="white-space:pre-wrap">${esc(c.summary||'Clinical summary not yet written')}</div>${c.consultations.map(n=>`<h3>${fmtDateTime(n.created_at)} · ${esc(n.doctor_name)}</h3><p>${esc(n.diagnosis||'')}</p><p style="white-space:pre-wrap">${esc(n.plan||'')}\n${esc(n.advice||'')}</p>`).join('')}</section>`:''}`+diagnosticHTML,{paper:c?'A4':fitPaper(doc.html)});
}
