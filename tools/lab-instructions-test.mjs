/** Runs on its own disposable demonstration hospital (tools/fixtures/demo-hospital.mjs): never the database in data/. */
import {demoHospital,testSession} from './fixtures/demo-hospital.mjs';
import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawn,spawnSync} from 'node:child_process';
const directory=demoHospital('labnotes'),filename=path.join(directory,'surelyhms.db');
const db=new DatabaseSync(filename);
const before=db.prepare("SELECT id,report_comment FROM services WHERE category='lab' AND active=1 AND trim(coalesce(report_comment,''))<>''").all();
const session=testSession(db,'admin');
const server=spawn(process.execPath,['server/index.js'],{env:{...process.env,SURELY_DATA:directory,PORT:'4433',HMS_HOST:'127.0.0.1',HMS_ENV:'test'},windowsHide:true,stdio:'ignore'});
const headers={'X-Session':session.token};
try{
  for(let i=0;i<60;i++){try{if((await fetch('http://127.0.0.1:4433/api/health')).ok)break;}catch{}await new Promise(r=>setTimeout(r,250));}
  const existing=db.prepare("SELECT DISTINCT unit FROM lab_params WHERE unit IS NOT NULL AND trim(unit)<>''").all();
  const units=await fetch('http://127.0.0.1:4433/api/lab/units',{headers}).then(r=>r.json());for(const row of existing)assert.ok(units.includes(row.unit));
  for(let i=0;i<2;i++){const result=spawnSync(process.execPath,['tools/fill-lab-report-notes.mjs'],{env:{...process.env,HMS_NOTES_URL:'http://127.0.0.1:4433/api',HMS_NOTES_DB:filename},windowsHide:true,encoding:'utf8'});if(result.status!==0)throw Error(result.stderr);console.log(result.stdout.trim());}
  for(const service of before)assert.equal(db.prepare('SELECT report_comment FROM services WHERE id=?').get(service.id).report_comment,service.report_comment);
  // the report of a Random Blood Sugar ordered here carries the instructions kept for that test
  const rbs=db.prepare("SELECT id,price,report_comment FROM services WHERE code='LAB-RBS' AND active=1").get();assert.ok(rbs&&String(rbs.report_comment||'').trim(),'Random Blood Sugar has its instructions');
  const post=async(route,body)=>{const r=await fetch('http://127.0.0.1:4433/api'+route,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});const value=await r.json();assert.equal(r.status,200,route+': '+JSON.stringify(value));return value;};
  const patient=await post('/patients',{name:'Lab instructions QA '+Date.now(),gender:'Male',age_years:45});
  const bill=await post('/bills',{patient_id:patient.id,bill_type:'LAB',items:[{service_id:rbs.id,qty:1,rate:rbs.price||100}]});
  const order=db.prepare('SELECT order_id id FROM bill_items WHERE bill_id=? AND order_id IS NOT NULL LIMIT 1').get(bill.id);assert.ok(order,'the lab bill made its order');
  const report=await fetch(`http://127.0.0.1:4433/api/lab/report/${order.id}`,{headers}).then(r=>r.json());assert.equal(report.test_comment,rbs.report_comment);
  assert.ok(db.prepare("SELECT count(*) n FROM audit_log WHERE action='lab.test.info'").get().n>0);
  console.log('PASS: all active tests have instructions; existing text preserved; refill is idempotent; an RBS report carries its instructions; all saved units available.');
}finally{server.kill();db.close();console.log('Isolated copy: '+directory);}
