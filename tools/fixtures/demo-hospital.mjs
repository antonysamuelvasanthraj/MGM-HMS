/**
 * Test fixtures only. Never imported by the application or its installer.
 *
 * A disposable demonstration hospital for one test, so that no test reads the database in data/ (which may be a real
 * hospital's) or the private login sheet of the project:
 *   - the admin-only bootstrap and the workflow fixtures of hospital.mjs (logins admin, doctor, reception, nurse, lab, pharmacy),
 *   - the demonstration masters (wards and beds, lab tests with ranges, scans, the medicine catalogue, payers, packages),
 *   - the department logins of the demonstration (hosp.admin, reception, billing, lab.tech, lab.manager, radiologist, ...).
 * Every login has the password `surely`; the sheet the staff seed writes stays in the test's own folder.
 *
 *   const S = demoHospital('mode');            // folder surelyhms-test-mode-XXXX in the temporary directory
 *   const srv = startServer(S, 4393);          // server/index.js on that folder
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '../..');
export const TEST_PASSWORD = 'surely';

const MARK = '.demo-hospital';   // written into every folder made here: only such a folder is ever removed by sweep()

/**
 * Runs do not pile up in the temporary directory: before a test makes its folder, the folders it made on earlier runs are
 * removed. The newest one stays until the next run, for looking into a failure. Only a folder made here (it holds the
 * mark) and older than ten minutes (so never one a run is still using) is touched.
 */
function sweep(name) {
  const tmp = os.tmpdir(), prefix = `surelyhms-test-${name}-`;
  for (const entry of fs.readdirSync(tmp)) {
    if (!entry.startsWith(prefix)) continue;
    const dir = path.join(tmp, entry), mark = path.join(dir, MARK);
    try {
      if (fs.existsSync(mark) && Date.now() - fs.statSync(mark).mtimeMs > 10 * 60 * 1000) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
    } catch { /* still open somewhere: left for a later run */ }
  }
}

export function demoHospital(name, { masters = true, staff = true } = {}) {
  sweep(name);
  const S = fs.mkdtempSync(path.join(os.tmpdir(), `surelyhms-test-${name}-`));
  fs.writeFileSync(path.join(S, MARK), new Date().toISOString());
  const env = { ...process.env, SURELY_DATA: S, NODE_ENV: 'test' };
  const run = (script) => {
    const r = spawnSync(process.execPath, [script], { cwd: root, env, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`${script} failed on the test folder: ${(r.stderr || r.stdout || '').slice(-600)}`);
  };
  run('tools/fixtures/hospital.mjs');
  if (masters) run('tools/seed-demo-masters.mjs');
  if (staff) run('tools/seed-demo-staff.mjs');
  return S;
}

/** The application on a test folder; resolves when it answers. */
export async function startServer(S, port, { env = {}, mode = 'demo' } = {}) {
  const srv = spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, PORT: String(port), SURELY_DATA: S, HMS_HOST: '127.0.0.1', HMS_ENV: mode, ...env }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  srv.errOut = ''; srv.stderr.on('data', (d) => { srv.errOut += d; });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return srv; } catch { /* not up yet */ }
    if (srv.exitCode !== null) throw new Error(`The test server stopped while starting on port ${port}: ${srv.errOut.slice(-600)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  srv.kill();
  throw new Error(`The test server did not answer on port ${port}: ${srv.errOut.slice(-600)}`);
}

/** A signed-in session of one login of a test folder, written straight into its database: `{ token }` for the X-Session header. */
export function testSession(db, username) {
  const user = db.prepare('SELECT id FROM users WHERE username=?').get(username);
  if (!user) throw new Error(`The test hospital has no login ${username}`);
  const token = `test-${username}-${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO sessions(token,user_id) VALUES(?,?)').run(token, user.id);
  return { token };
}
