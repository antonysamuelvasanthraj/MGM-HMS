/**
 * A copy of the server's backups on another computer.
 *
 * The server writes one verified backup a day into its own data folder — on the same disk as the database. If that
 * disk or that server is lost, those backups are lost with it. This tool, run on the owner's computer, copies the
 * newest complete backup from the server to a folder here, checks every file against the backup's own list
 * (SHA-256) and the database for damage, keeps the newest few copies, and leaves a note on the server so that
 * Settings → Go-live and Settings → Backups say when a copy last left it.
 *
 *   npm run backup:pull                         copy the newest backup to this computer
 *   npm run backup:pull -- --dry                only say what would be copied (names and sizes, nothing is copied)
 *   npm run backup:pull -- --to "F:\HMS copies" copy into another folder (or set HMS_BACKUP_COPY_DIR)
 *   npm run backup:pull -- --keep 30            how many copies stay here (default 14)
 *
 * It only reads the server: nothing there is changed except the small note backups/offsite-copy.json.
 * The copies hold every patient record — keep the folder on a drive only the owner can open, and never in git.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyBackup } from '../deployment/backup.mjs';

const KEY = process.env.HMS_ORACLE_KEY || 'C:/Users/SAMUEL/.ssh/hms_oracle_key';
const HOST = process.env.HMS_ORACLE_HOST || 'opc@140.245.201.165';
const REMOTE = process.env.HMS_ORACLE_BACKUPS || '/opt/mgm-hms/data/backups';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const dry = args.includes('--dry');
const keep = Math.min(365, Math.max(1, parseInt(flag('--keep'), 10) || 14));
// beside the project, never inside it: the copies must not reach git or the server again
const DEST = path.resolve(flag('--to') || process.env.HMS_BACKUP_COPY_DIR || path.join(ROOT, '..', `${path.basename(ROOT)} backups`));
const NAME = /^hms-[\w-]+$/;

const sshArgs = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=25', '-o', 'StrictHostKeyChecking=accept-new', '-i', KEY];
const ssh = (cmd) => execFileSync('ssh', [...sshArgs, HOST, cmd], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).replace(/\r/g, '');
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
const stop = (msg) => { console.error(`\nBackup NOT copied: ${msg}`); process.exit(1); };

if (path.resolve(DEST).startsWith(ROOT + path.sep) || path.resolve(DEST) === ROOT) stop(`the folder ${DEST} is inside the project. Choose a folder outside it with --to.`);

// 1. the newest complete backup on the server (a finished one has its manifest.json)
let name;
try {
  name = ssh(`cd ${REMOTE} && ls -1dt hms-*/manifest.json 2>/dev/null | head -1`).trim().replace(/\/manifest\.json$/, '');
} catch (e) { stop(`the server did not answer (${String(e.message || e).split('\n')[0]}).`); }
if (!NAME.test(name || '')) stop('no finished backup was found on the server.');

const listing = ssh(`cd ${REMOTE}/${name} && find . -type f -printf '%s %P\\n'`).trim().split('\n').filter(Boolean)
  .map((l) => { const at = l.indexOf(' '); return { size: +l.slice(0, at), file: l.slice(at + 1) }; });
const total = listing.reduce((s, f) => s + f.size, 0);
console.log(`Newest backup on the server: ${name} — ${listing.length} file(s), ${mb(total)}`);
console.log(`Copies on this computer are kept in: ${DEST}`);

const target = path.join(DEST, name);
if (fs.existsSync(path.join(target, 'manifest.json'))) {
  console.log('This backup is already here. Checking it once more…');
  await verifyBackup(target).catch((e) => stop(`the copy already here is damaged (${e.message}). Delete the folder ${target} and run this again.`));
  if (!dry) note(name);
  console.log(`Checked: ${name} is complete.${dry ? '' : ' The server now shows when this copy was last confirmed.'}`);
  process.exit(0);
}
if (dry) { console.log(`--dry: nothing copied. Without --dry, ${mb(total)} would be copied to ${target}`); process.exit(0); }

// 2. copy into a .partial folder, check it, and only then give it its name
fs.mkdirSync(DEST, { recursive: true });
const partial = `${target}.partial`;
fs.rmSync(partial, { recursive: true, force: true });
console.log('Copying…');
try {
  execFileSync('scp', ['-q', '-r', ...sshArgs, `${HOST}:${REMOTE}/${name}`, partial], { stdio: 'inherit' });
} catch (e) { fs.rmSync(partial, { recursive: true, force: true }); stop(`the copy stopped part-way (${String(e.message || e).split('\n')[0]}). Nothing half-copied was kept.`); }
try { await verifyBackup(partial); } catch (e) { fs.rmSync(partial, { recursive: true, force: true }); stop(`the copy did not pass the check (${e.message}). Nothing was kept — run this again.`); }
fs.renameSync(partial, target);

// 3. only the newest copies stay
const mine = fs.readdirSync(DEST).filter((n) => NAME.test(n) && fs.existsSync(path.join(DEST, n, 'manifest.json'))).sort().reverse();
for (const old of mine.slice(keep)) { fs.rmSync(path.join(DEST, old), { recursive: true, force: true }); console.log(`Removed the oldest copy here: ${old}`); }

// 4. the note the server shows in Settings
note(name);
console.log(`\nDone. ${name} (${mb(total)}) is on this computer, checked file by file and the database tested.`);
console.log(`${Math.min(mine.length, keep)} cop${Math.min(mine.length, keep) === 1 ? 'y is' : 'ies are'} kept in ${DEST}. Run this at least once a week.`);

/** Tell the server a checked copy left it: its own local time, the backup's name and this computer's name. */
function note(backup) {
  const to = os.hostname().replace(/[^\w .-]/g, '').slice(0, 60) || 'another computer';
  try {
    ssh(`printf '{"at":"%s","name":"%s","to":"%s"}\\n' "$(date '+%Y-%m-%d %H:%M:%S')" '${backup}' '${to}' > ${REMOTE}/offsite-copy.json`);
  } catch (e) { console.log(`(The copy is safe here, but the server could not be told: ${String(e.message || e).split('\n')[0]})`); }
}
