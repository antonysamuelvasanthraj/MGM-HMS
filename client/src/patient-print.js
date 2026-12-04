import { printedReference } from './lab-print.js';
import {api,esc,money,fmtDateTime,printDocument,state,toast} from './views/_kit.js';
const payerLabels={self:"Self-pay",insurance:"Insurance / TPA",aarogyasri:"Aarogyasri",corporate:"Corporate credit",trust:"Trust",credit:"Patient credit",free:"Approved free treatment"};
const careLabels={IP:"IPD — Inpatient",OP:"OPD — Outpatient",ER:"ER — Emergency",LAB:"Laboratory",PHARM:"Pharmacy",IMG:"Imaging"};
const printStyle=`<style>body{font-family:Arial,sans-serif;color:#172b4d;line-height:1.45}h1{font-size:20px;font-weight:700;margin:10px 0 5px}h2{font-size:16px;font-weight:700;margin:20px 0 10px;padding-bottom:6px;border-bottom:2px solid #881d2c}h3{font-size:14px;font-weight:700;margin:14px 0 6px}p{margin:7px 0}thead{background:#f1f4f8}th{font-weight:700}section{margin:16px 0}table{margin:10px 0}td:nth-last-child(-n+3){font-variant-numeric:tabular-nums}.stay-summary{border:1px solid #cbd5e1;background:#f8fafc;padding:12px;margin:16px 0}</style>`;
const BANNER='/assets/mgm-estimation-logo.jpeg';
const header=(patient)=>`${printStyle}<img src="${BANNER}" alt="MGM Hospitals" style="width:100%;max-width:760px;height:auto"><p style="margin-top:4px">${esc(state.meta.settings.address||'')} · ${esc(state.meta.settings.phone||'')}</p><p>${esc(patient.patient_name)} · ${esc(patient.uhid)} · ${esc(patient.ip_no||'')}</p>`;
const PAYERS=['insurance','aarogyasri','corporate','trust'];
const HEADS=[['bed','Room & bed'],['consultation','Consultant visits'],['ipd','Nursing & ward services'],['nursing','Nursing & ward services'],['emergency','Emergency care'],['procedure','Procedures & OT'],['ot','Procedures & OT'],['lab','Laboratory'],['imaging','Imaging'],['pharmacy','Pharmacy'],['consumable','Consumables'],['package','Package']];
const headOf=(cat)=>(HEADS.find(([k])=>k===cat)||[null,'Other charges'])[1];
/** Small bills print on half an A4 sheet (cut in two); bigger ones take the whole page. */
export const billPaper = (lines) => (lines <= 3 ? 'A5 landscape' : 'A4');
const wordsOf = (n) => { const o=['','One','Two','Three','Four','Five','Six','Seven','Eight','Nine','Ten','Eleven','Twelve','Thirteen','Fourteen','Fifteen','Sixteen','Seventeen','Eighteen','Nineteen'],t=['','','Twenty','Thirty','Forty','Fifty','Sixty','Seventy','Eighty','Ninety'],two=(x)=>x<20?o[x]:t[Math.floor(x/10)]+(x%10?' '+o[x%10]:''),three=(x)=>(x>=100?o[Math.floor(x/100)]+' Hundred'+(x%100?' and ':''):'')+(x%100?two(x%100):''),v=Math.round(Math.abs(+n||0)*100),r=Math.floor(v/100),p=v%100,parts=[[Math.floor(r/10000000),'Crore'],[Math.floor(r/100000)%100,'Lakh'],[Math.floor(r/1000)%100,'Thousand']].filter(([k])=>k).map(([k,u])=>two(k)+' '+u);if(r%1000)parts.push(three(r%1000));return `${parts.join(' ')||'Zero'}${p?` and ${two(p)} Paise`:''} only`; };
/** Repeated lines (daily bed, nursing, hourly monitor, the same service twice) become one line:
 *  quantity and amount summed, with the number of days and the date range. Waivers stay on their own line. */
const DAY_SUFFIX=/\s+—\s+day\s+\d+\s*(\((\d{4}-\d{2}-\d{2})\))?.*$/i;
export function mergeLines(items,fallbackStamp=''){
 const out=new Map();
 for(const raw of items||[]){
  const i=raw.created_at||!fallbackStamp?raw:{...raw,created_at:fallbackStamp};   // older lines carry no time: use the bill's
  const text=String(i.description||''),m=text.match(DAY_SUFFIX),base=text.replace(DAY_SUFFIX,'');
  const day=(m&&m[2])||String(i.created_at||'').slice(0,10);
  const key=[i.bill_no||'',i.category||'',base.toLowerCase(),Number(i.rate||0),Number(i.amount)<0?'-':'+',i.batch_id||'',i.visiting_doctor_id||''].join('|');
  let g=out.get(key);
  if(!g){g={...i,description:base,qty:0,amount:0,discount:0,print_paid:0,count:0,days:new Set(),from:day,to:day,daily:!!m};out.set(key,g);}
  g.qty+=Number(i.qty||0);g.amount+=Number(i.amount||0);g.discount+=Number(i.discount||0);g.print_paid+=Number(i.print_paid||0);g.count++;
  if(m)g.daily=true;
  if(day){g.days.add(day);if(!g.from||day<g.from)g.from=day;if(!g.to||day>g.to)g.to=day;}
  if(String(i.created_at||'')>String(g.created_at||''))g.created_at=i.created_at;
 }
 const r2=(n)=>Math.round(n*100)/100;
 return [...out.values()].map(g=>({...g,qty:r2(g.qty),amount:r2(g.amount),discount:r2(g.discount),print_paid:r2(g.print_paid),dayCount:g.days.size}));
}
const dmy=(d)=>String(d||'').slice(0,10).split('-').reverse().join('-');
/** " × 5 days" (with {range:true}: " × 5 days (01-12-2026 to 05-12-2026)") for merged daily lines; " × 3" for a service repeated on separate lines. */
export function mergedNote(g,{range=false}={}){
 if(!g.count||g.count<2)return '';
 if(g.daily)return ` × ${g.count} day${g.count>1?'s':''}${range&&g.from&&g.to&&g.from!==g.to?` (${dmy(g.from)} to ${dmy(g.to)})`:''}`;
 return ` × ${g.count}`;
}
export const mergedDate=(g)=>g.from&&g.to&&g.from!==g.to?`${dmy(g.from)} – ${dmy(g.to)}`:dmy(g.from||g.created_at);
/** One bill laid out like the discharge bill: patient strip, services grouped by department, totals, amount in words. */
export function billSheet(b,{signature=true,grouped=false}={}){
 const payments=(b.payments||[]).filter(p=>!p.cancelled);
 const items=mergeLines((b.items||[]).filter(i=>Number(i.amount)!==0||!i.waiver_of),b.created_at);
 const groups=[...new Set(items.map(i=>headOf(i.category)))],small=!grouped&&items.length<=3,many=groups.length>1&&!small;
 const day=(v)=>esc(String(v||b.bill_date||'').slice(0,10).split('-').reverse().join('-'));
 const row=(l,v,st='')=>`<tr${st?` style="${st}"`:''}><td>${l}</td><td style="text-align:right">${v}</td></tr>`;
 const lineDisc=Math.round(items.reduce((t,i)=>t+Number(i.discount||0),0)*100)/100,dc=lineDisc>0.005&&!b.show_paid_column,cols=dc?7:6;
 return `${printStyle}<table style="width:100%;border-collapse:collapse;margin:6px 0"><tr><td><b>Patient:</b> ${esc(b.patient_name)}</td><td><b>Age / Gender:</b> ${esc(b.age_years??'')} / ${esc(b.gender||'')}</td><td><b>Bill no:</b> ${esc(b.bill_no)}</td></tr>
   <tr><td><b>UHID:</b> ${esc(b.uhid)}</td><td><b>Mobile:</b> ${esc(b.mobile||'—')}</td><td><b>Date:</b> ${day(b.bill_date||b.created_at)}</td></tr>
   <tr><td><b>${b.referred_by?'Referred by':'Doctor'}:</b> ${esc(b.referred_by||b.doctor_name||'—')}</td><td><b>Payer:</b> ${esc(payerLabels[b.payer_type]||b.payer_type||'Self-pay')}</td><td><b>Type:</b> ${esc(careLabels[b.bill_type]||b.bill_type)}</td></tr>${b.referral_name?`<tr><td colspan="3"><b>Referred by:</b> ${esc(b.referral_name)}</td></tr>`:''}</table>
  ${payments.length?`<h3>Payment history</h3><table style="width:100%"><thead><tr><th>Receipt</th><th>Date</th><th>Mode</th><th>Status</th><th>Amount</th></tr></thead><tbody>${payments.map(p=>`<tr><td>${esc(p.receipt_no||'')}</td><td>${esc(fmtDateTime(p.received_at||p.created_at))}</td><td>${esc(p.mode||'')}</td><td>${esc(p.status||'received')}</td><td style="text-align:right">${money(p.amount,2)}</td></tr>`).join('')}</tbody></table>`:''}
  <h2>${esc(careLabels[b.bill_type]||'Bill')} — itemised bill</h2>
  <table style="width:100%;border-collapse:collapse"><thead><tr><th style="width:34px">S.No</th><th>Particulars</th><th>Date</th><th style="text-align:right">Qty</th><th style="text-align:right">Rate</th>${dc?'<th style="text-align:right">Discount</th>':''}<th style="text-align:right">${b.show_paid_column?'Paid':'Charge'}</th></tr></thead><tbody>
  ${(small?[null]:groups).map(g=>{const rows=small?items:items.filter(i=>headOf(i.category)===g);const sub=rows.reduce((t,i)=>t+Number(b.show_paid_column?i.print_paid:i.amount),0);let n=0;
    return `${many?`<tr><td colspan="${cols}" style="background:#f1f4f8;font-weight:700">${esc(g)}</td></tr>`:''}${rows.map(i=>`<tr><td>${++n}</td><td>${esc(i.description)}${esc(mergedNote(i))}${esc(i.line_note||'')}</td><td>${esc(mergedDate(i))}</td><td style="text-align:right">${i.qty}</td><td style="text-align:right">${money(i.rate,2)}</td>${dc?`<td style="text-align:right">${Number(i.discount)>0?'− '+money(i.discount,2):''}</td>`:''}<td style="text-align:right;${b.show_paid_column&&i.print_due?'font-weight:bold':''}">${b.show_paid_column&&i.print_free>0&&!i.print_paid?'− '+money(i.print_free,2):money(b.show_paid_column?i.print_paid:i.amount,2)}</td></tr>`).join('')}
      ${many?`<tr><td colspan="${cols-1}" style="text-align:right;font-weight:600">${esc(g)} total</td><td style="text-align:right;font-weight:600">${money(sub,2)}</td></tr>`:''}`;}).join('')}
  </tbody></table>
  <table style="width:55%;margin-left:auto;border-collapse:collapse">
   ${lineDisc>0.005?row('Charges before discount',money(Number(b.gross)+lineDisc,2))+row('Service discount','− '+money(lineDisc,2)):row('Gross charges',money(b.gross,2))}${Number(b.discount)>0?row('Bill discount'+(b.discount_reason?` <span style="font-size:11px">(${esc(b.discount_reason)})</span>`:''),'− '+money(b.discount,2)):''}${Number(b.tax)>0?row('Tax',money(b.tax,2)):''}
   ${row('<b>Total</b>',`<b>${money(b.total,2)}</b>`,'border-top:2px solid #172b4d')}${Number(b.free_treatment_value)>0?row('Approved free treatment','− '+money(b.free_treatment_value,2)):''}${Number(b.covered_amount)>0?row('Payer / other coverage','− '+money(b.covered_amount,2)):''}${row('Received','− '+money(b.paid,2))}${row(Number(b.balance)>0.005?'<b>Outstanding due</b>':'<b>Balance</b>',`<b>${money(b.balance,2)}</b>`)}
  </table>
  ${Number(b.paid)>0?`<p style="margin:8px 0 0"><b>Paid amount (Rs.):</b> ${esc(wordsOf(b.paid))}</p>`:''}
  ${signature?`<div style="display:flex;justify-content:space-between;margin-top:${small?14:26}px"><span>Patient / attendant signature</span><span>Billing / authorised signatory</span></div>`:''}`;
}
export async function printPatientPrescription(patientId,rxId){
 const rows=await api.get(`/prescriptions?patient_id=${patientId}`),r=rows.find(x=>x.id===+rxId);
 if(!r){toast('Prescription not found','warning');return;}
 printDocument(`Prescription — ${r.patient_name}`,header(r)+`<h2>Prescription</h2><p>${fmtDateTime(r.created_at)} · ${esc(r.doctor_name)} · ${esc(r.encounter_no||'')} · ${esc(r.status)}</p><table style="width:100%;border-collapse:collapse"><thead><tr><th>Medicine</th><th>Dose / route</th><th>Frequency</th><th>Days</th><th>Qty</th><th>Dispensed / Remaining</th><th>Instructions</th></tr></thead><tbody>${r.items.map(i=>`<tr><td>${esc(i.drug)}</td><td>${esc(i.dose||'')} ${esc(i.route||'')}</td><td>${esc(i.frequency||'')}</td><td>${i.duration_days||''}</td><td>${i.qty||''}</td><td>${i.dispensed_qty||0} / ${Math.max(0,(i.qty||0)-(i.dispensed_qty||0))}</td><td>${esc(i.instructions||'')}</td></tr>`).join('')}</tbody></table><p>${esc(r.notes||'')}</p><p>All prescribed medicines are listed. Remaining quantities may be purchased outside. Substitutions require doctor approval.</p><p>Doctor signature: __________________</p>`);
}
export async function printStay(id,includeClinical=false){
 const d=await api.get(`/ipd/admissions/${id}/print-pack`),a=d.admission;
 const visibleBills=d.bills.filter(b=>!(Number(b.total)===0 && b.items.length && b.items.every(i=>Number(i.amount)===0 && /^DEMO /i.test(i.description))));
 const items=mergeLines(visibleBills.flatMap(b=>b.items.filter(i=>Number(i.amount)!==0||!i.waiver_of).map(i=>({...i,bill_no:b.bill_no,created_at:i.created_at||b.created_at}))));
 const gross=items.filter(i=>Number(i.amount)>0).reduce((t,i)=>t+Number(i.amount),0);
 const waived=-items.filter(i=>Number(i.amount)<0).reduce((t,i)=>t+Number(i.amount),0);
 const lineDisc=Math.round(items.filter(i=>Number(i.amount)>0).reduce((t,i)=>t+Number(i.discount||0),0)*100)/100;
 const billDisc=visibleBills.reduce((t,b)=>t+Number(b.discount||0),0);
 const received=visibleBills.reduce((t,b)=>t+Number(b.paid||0),0);
 const covered=visibleBills.reduce((t,b)=>t+Number(b.covered_amount||0),0);
 // a payer stay: what is still open on payer bills is due from the payer (claimed later), not from the patient
 const payerOpen=visibleBills.filter(b=>PAYERS.includes(b.payer_type)).reduce((t,b)=>t+Math.max(0,Number(b.balance||0)),0);
 const patientDue=visibleBills.filter(b=>!PAYERS.includes(b.payer_type)).reduce((t,b)=>t+Number(b.balance||0),0);
 const payerName=a.claim?.tpa||payerLabels[a.financial_category]||'Payer';
 const groups=[...new Set(items.map(i=>headOf(i.category)))];
 const row=(l,v,st='')=>`<tr${st?` style="${st}"`:''}><td>${l}</td><td style="text-align:right">${v}</td></tr>`;
 const billHTML=`<table style="width:100%;border-collapse:collapse;margin:8px 0"><tr><td><b>Patient:</b> ${esc(a.patient_name)}</td><td><b>Age / Gender:</b> ${esc(a.age_years??'')} / ${esc(a.gender||'')}</td></tr>
   <tr><td><b>UHID:</b> ${esc(a.uhid)}</td><td><b>IP No:</b> ${esc(a.ip_no)}</td></tr>
   <tr><td><b>Ward / Bed:</b> ${esc(a.ward_name||'—')} / ${esc(a.bed_no||'—')}</td><td><b>Payer:</b> ${esc(PAYERS.includes(a.financial_category)?payerName:payerLabels[a.financial_category]||a.financial_category)}${a.claim?` · ${esc(a.claim.claim_no)}`:''}</td></tr>
   <tr><td><b>Admitted:</b> ${fmtDateTime(a.admitted_at)}</td><td><b>Discharged:</b> ${a.discharged_at?fmtDateTime(a.discharged_at):'Still admitted'}</td></tr>
   <tr><td${a.referral_name?'':' colspan="2"'}><b>Consultant:</b> ${esc(a.consultant_name||'')}</td>${a.referral_name?`<td><b>Referred by:</b> ${esc(a.referral_name)}</td>`:''}</tr></table>
  <h2>${a.discharged_at?'Final bill — complete stay':'Inpatient bill — stay to date'}</h2>
  <table style="width:100%;border-collapse:collapse"><thead><tr><th>Date</th><th>Particulars</th><th>Bill</th><th style="text-align:right">Qty</th><th style="text-align:right">Rate</th>${lineDisc>0.005?'<th style="text-align:right">Discount</th>':''}<th style="text-align:right">Amount</th></tr></thead><tbody>
  ${groups.map(g=>{const dc=lineDisc>0.005,cols=dc?7:6;const rows=items.filter(i=>headOf(i.category)===g);const sub=rows.reduce((t,i)=>t+Number(i.amount),0);
    return `<tr><td colspan="${cols}" style="background:#f1f4f8;font-weight:700">${esc(g)}</td></tr>${rows.map(i=>`<tr><td>${esc(mergedDate(i))}</td><td>${esc(i.description)}${esc(mergedNote(i))}</td><td style="font-size:11px">${esc(i.bill_no)}</td><td style="text-align:right">${i.qty}</td><td style="text-align:right">${money(i.rate,2)}</td>${dc?`<td style="text-align:right">${Number(i.discount)>0?'− '+money(i.discount,2):''}</td>`:''}<td style="text-align:right">${money(i.amount,2)}</td></tr>`).join('')}
      <tr><td colspan="${cols-1}" style="text-align:right;font-weight:600">${esc(g)} total</td><td style="text-align:right;font-weight:600">${money(sub,2)}</td></tr>`;}).join('')}
  </tbody></table>
  <table style="width:55%;margin-left:auto;border-collapse:collapse">
   ${lineDisc>0.005?row('Charges before discount',money(gross+lineDisc,2))+row('Service discount','− '+money(lineDisc,2)):row('Gross charges',money(gross,2))}${waived?row('Waived / concessions','− '+money(waived,2)):''}${billDisc>0.005?row('Bill discount','− '+money(billDisc,2)):''}
   ${covered?row(`Settled by ${esc(payerName)}`,'− '+money(covered,2)):''}
   ${payerOpen?row(`<b>Payable by ${esc(payerName)}</b> (claimed by the hospital)`,`<b>${money(payerOpen,2)}</b>`):''}
   ${row('Received from patient','− '+money(received,2))}
   ${row(`<b>${patientDue<0?'Advance to return':'Patient balance'}</b>`,`<b>${money(Math.abs(patientDue),2)}</b>`,'border-top:2px solid #172b4d')}
  </table>
  ${visibleBills.some(b=>b.receipts.length)?`<h3>Receipts</h3><p>${visibleBills.flatMap(b=>b.receipts.map(r=>`${esc(r.receipt_no)} · ${esc(String(r.created_at||r.pay_date||'').slice(0,10))} · ${esc(r.mode)} · ${money(r.amount,2)}`)).join('<br>')}</p>`:''}
  <div style="display:flex;justify-content:space-between;margin-top:40px"><span>Patient / attendant signature</span><span>Billing / authorised signatory</span></div>`;
 const c=includeClinical?d.clinical:null;
 const diagnosticHTML=c?(c.diagnostics||[]).map(o=>`<section style="page-break-inside:avoid"><h3>${esc(o.order_no)} · ${esc(o.label)} · ${esc(o.status)}</h3>${o.results.length?`<table style="width:100%"><thead><tr><th>Parameter</th><th>Result</th><th>Flag</th><th>Biological reference</th></tr></thead><tbody>${o.results.map(r=>`<tr><td>${esc(r.name)}</td><td>${esc(r.value)}</td><td>${esc(r.flag||'')}</td><td>${esc(printedReference(r))}</td></tr>`).join('')}</tbody></table>`:''}${o.reports.map(r=>`<p>${esc(r.status)} · ${r.signed_at?fmtDateTime(r.signed_at):'Not signed'}</p><p style="white-space:pre-wrap">${esc(r.technique||'')}\n${esc(r.findings||'')}\n${esc(r.impression||'')}\n${esc(r.advice||'')}</p>`).join('')}</section>`).join(''):'';
 printDocument(`Discharge documents — ${a.ip_no}`,`${printStyle}<img src="${BANNER}" alt="MGM Hospitals" style="width:100%;max-width:760px;height:auto"><p style="margin-top:4px">${esc(state.meta.settings.address||'')} · ${esc(state.meta.settings.phone||'')}</p>${billHTML}${c?`<section style="page-break-before:always"><h2>Current diagnosis & clinical discharge record</h2><p>Summary status: ${esc(c.summary_status||'Not signed')}</p><p><b>Diagnosis:</b> ${esc(c.diagnosis||'Not recorded')}</p><div style="white-space:pre-wrap">${esc(c.summary||'Clinical summary not yet written')}</div>${c.consultations.map(n=>`<h3>${fmtDateTime(n.created_at)} · ${esc(n.doctor_name)}</h3><p>${esc(n.diagnosis||'')}</p><p style="white-space:pre-wrap">${esc(n.plan||'')}\n${esc(n.advice||'')}</p>`).join('')}</section>`:''}`+diagnosticHTML);
}
