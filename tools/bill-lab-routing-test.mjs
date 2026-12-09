/** Runs on its own disposable demonstration hospital (tools/fixtures/demo-hospital.mjs): never the database in data/. */
import {demoHospital,testSession} from './fixtures/demo-hospital.mjs';
import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawn} from 'node:child_process';
const directory=demoHospital('billlab');
const db=new DatabaseSync(path.join(directory,'surelyhms.db'));const session=testSession(db,'admin');
const server=spawn(process.execPath,['server/index.js'],{env:{...process.env,SURELY_DATA:directory,PORT:'4434',HMS_HOST:'127.0.0.1',HMS_ENV:'test'},windowsHide:true,stdio:'ignore'});
async function call(route,body){const r=await fetch('http://127.0.0.1:4434/api'+route,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Session':session.token},body:body===undefined?undefined:JSON.stringify(body)});const value=await r.json();assert.equal(r.status,200,JSON.stringify(value));return value;}
try{
  for(let i=0;i<60;i++){try{await call('/pharmacy/suppliers');break;}catch(e){if(i===59)throw e;await new Promise(r=>setTimeout(r,250));}}
  const lab=db.prepare("SELECT id FROM services WHERE category='lab' AND active=1 AND price>0 ORDER BY id LIMIT 2").all();assert.equal(lab.length,2,'two priced lab tests in the tariff');
  const doctor=db.prepare("SELECT id FROM users WHERE role='doctor' AND active=1 ORDER BY id LIMIT 1").get();
  const patient=await call('/patients',{name:'Lab routing QA '+Date.now(),gender:'Female',age_years:37});
  // a paid lab bill from the time before a billed test reached the lab by itself: its line names no order
  const old=await call('/bills',{patient_id:patient.id,bill_type:'LAB',items:[{service_id:lab[0].id,qty:1,rate:150}],collect:true,mode:'cash',collect_amount:150});
  const oldLine=db.prepare('SELECT id,order_id FROM bill_items WHERE bill_id=? LIMIT 1').get(old.id);assert.ok(oldLine.order_id);
  db.prepare("UPDATE orders SET status='cancelled' WHERE id=?").run(oldLine.order_id);db.prepare('UPDATE bill_items SET order_id=NULL WHERE id=?').run(oldLine.id);
  const before=db.prepare('SELECT total,paid FROM bills WHERE id=?').get(old.id);assert.equal(before.paid,150);
  const repaired=await call(`/bills/${old.id}/route-diagnostics`,{});assert.equal(repaired.order_ids.length,1);
  const order=db.prepare('SELECT * FROM orders WHERE id=?').get(repaired.order_ids[0]);assert.ok(['ordered','verified'].includes(order.status));assert.equal(order.category,'lab');assert.equal(order.service_id,lab[0].id);
  assert.deepEqual(db.prepare('SELECT total,paid FROM bills WHERE id=?').get(old.id),before);
  assert.equal((await call(`/bills/${old.id}/route-diagnostics`,{})).order_ids.length,0);
  // a new lab bill on an open visit, and a line added to it, each make their order
  const visit=await call('/encounters',{patient_id:patient.id,doctor_id:doctor.id,collect:false});
  const bill=await call('/bills',{patient_id:patient.id,encounter_id:visit.encounter.id,bill_type:'LAB',items:[{service_id:lab[0].id,qty:1,rate:150}]});
  assert.ok(db.prepare('SELECT order_id FROM bill_items WHERE bill_id=?').get(bill.id).order_id);
  await call(`/bills/${bill.id}/items`,{service_id:lab[1].id,qty:1,rate:120});
  assert.equal(db.prepare('SELECT count(*) n FROM bill_items WHERE bill_id=? AND order_id IS NOT NULL').get(bill.id).n,2);
  // a lab bill for a patient with no visit gets a visit of its own, with no consultation
  const other=await call('/patients',{name:'Lab walk-in QA '+Date.now(),gender:'Male',age_years:52});
  const walkin=await call('/bills',{patient_id:other.id,bill_type:'LAB',items:[{service_id:lab[0].id,qty:1,rate:150}]});
  assert.ok(db.prepare('SELECT encounter_id FROM bills WHERE id=?').get(walkin.id).encounter_id);
  assert.equal(db.prepare('SELECT count(*) n FROM bill_items WHERE bill_id=?').get(walkin.id).n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM bills WHERE patient_id=? AND bill_type='OP'").get(other.id).n,0,'no consultation bill for tests alone');
  console.log('PASS: existing paid bill routed once without changing money; new bills and added diagnostic lines create linked orders.');
}finally{server.kill();db.close();console.log('Isolated copy: '+directory);}
