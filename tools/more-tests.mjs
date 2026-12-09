/**
 * The second set of tests: one flow each, every one on a disposable hospital of its own (tools/fixtures/demo-hospital.mjs or
 * tools/fixtures/hospital.mjs). None of them reads the database in data/ or the private login sheet.
 *
 *   npm run test:more                    all of them, one after another (it is the last step of `npm test`)
 *   npm run test:more -- payer lab       only those whose name holds one of the words given
 *
 * Every test is run even after one has failed; the end lists what failed with the last lines it printed.
 * Each test gets a temporary directory of its own inside one folder of this run: what it leaves there is removed as soon as
 * it has passed, and kept (and named) when it failed. A run that passed leaves nothing behind.
 * A new test of this kind is added to TESTS below. Not here, on purpose:
 *   lab-template-ui-test.mjs                          a browser test: it needs Playwright (PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROME)
 *   demo-lab-40paid-test.mjs, demo-mohan-history-test.mjs   checks of two one-time demonstration data scripts, written for
 *                                                     patients of the October 2026 demonstration database
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const RUN = 'surelyhms-test-run-', MARK = '.second-set-run';
const gone = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* still open somewhere: the next run's sweep takes it */ } };
const TESTS = [
  'admin-only-test', 'admin-settings-stock-review-test', 'bill-lab-routing-test', 'extended-workflow-test', 'front-office-access-test',
  'grn-deletion-test', 'hospital-mode-test', 'integration-profile-audit', 'investigation-queue-test', 'ipd-charge-plan-api-test',
  'ipd-late-approval-test', 'ipd-real-scenarios-test', 'lab-instructions-test', 'lab-operations-test', 'lab-result-guidance-test',
  'local-server-test', 'manual-workflow-test', 'outsourcing-test', 'payer-change-test', 'payer-context-test', 'payer-desks-complete-test',
  'payer-policy-test', 'payer-series-test', 'pharmacy-location-test', 'qa-fix-regression-test', 'quality-ui-test',
  'realtime-permissions-test', 'reception-ip-charge-test', 'reference-cleanup-test', 'scheme-line-payment-test',
];

const words = process.argv.slice(2).filter((a) => !a.startsWith('--')).map((w) => w.toLowerCase());
const chosen = words.length ? TESTS.filter((t) => words.some((w) => t.includes(w))) : TESTS;
if (!chosen.length) { console.error(`No test of the second set has a name holding: ${words.join(', ')}`); process.exit(1); }

// folders of earlier runs that were kept — a test had failed, or the run was stopped — go after a day; only this runner's own
for (const entry of fs.readdirSync(os.tmpdir())) {
  if (!entry.startsWith(RUN)) continue;
  const dir = path.join(os.tmpdir(), entry), mark = path.join(dir, MARK);
  try { if (fs.existsSync(mark) && Date.now() - fs.statSync(mark).mtimeMs > 24 * 60 * 60 * 1000) gone(dir); } catch { /* not ours to judge */ }
}
const runDir = fs.mkdtempSync(path.join(os.tmpdir(), RUN));
fs.writeFileSync(path.join(runDir, MARK), new Date().toISOString());
// the temporary directory a test and its server see: the names differ by system, and Windows reads them in any case
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(te?mp|tmpdir)$/i.test(k)));

const failed = [];
const began = Date.now();
for (const name of chosen) {
  const t0 = Date.now();
  const tmp = path.join(runDir, name);
  fs.mkdirSync(tmp);
  const r = spawnSync(process.execPath, [`tools/${name}.mjs`], { cwd: root, env: { ...base, TEMP: tmp, TMP: tmp, TMPDIR: tmp }, encoding: 'utf8', windowsHide: true, timeout: 5 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  const secs = ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (r.status === 0) { console.log(`  ok    ${secs} s  ${name}`); gone(tmp); continue; }
  console.log(`  FAIL  ${secs} s  ${name}${r.error?.code === 'ETIMEDOUT' ? '  (stopped after 5 minutes)' : ''}`);
  failed.push({ name, tmp, tail: out.trim().split(/\r?\n/).filter((l) => l.trim() && !/^\s+at /.test(l)).slice(-14).join('\n') });
}

const took = Math.round((Date.now() - began) / 1000);
if (failed.length) {
  for (const f of failed) console.error(`\n----- ${f.name}   (its hospital is kept in ${f.tmp})\n${f.tail}`);
  console.error(`\nFAIL second set: ${failed.length} of ${chosen.length} tests failed (${failed.map((f) => f.name).join(', ')}) — ${took} s`);
  process.exit(1);
}
gone(runDir);
console.log(`PASS second set: ${chosen.length} tests, each on a disposable hospital of its own — ${took} s`);
