/**
 * Automatic daily backup: one consistent copy of the database per day in
 * data/backups, including database, uploaded documents and counselling audio.
 * The last 30 daily bundles are kept; manual backups are never touched.
 * Copy the backups folder to another drive or cloud storage regularly.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, localStamp } from './db.js';
import { createBackup } from '../deployment/backup.mjs';

import { get } from './db.js';
// Settings → System: where backups go and how many daily ones are kept
const stored = (k) => get('SELECT value FROM settings WHERE key=?', k)?.value || '';
export const backupDir = () => stored('backup_dir').trim() || path.join(DATA_DIR, 'backups');
export const backupKeep = () => Math.min(365, Math.max(3, parseInt(stored('backup_keep'), 10) || 30));
/** Can the HMS write into this folder? (checked before a new backup folder is saved) */
export function folderWritable(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); const probe = path.join(dir, `.hms-probe-${process.pid}`); fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe); return true; }
  catch { return false; }
}

let running = false;
export async function dailyBackup() {
  if (running) return null;
  running = true;
  try {
    const DIR = backupDir();
    fs.mkdirSync(DIR, { recursive: true });
    const day = localStamp().slice(0, 10);
    const marker = path.join(DIR, 'daily-complete.json');
    try {
      const previous = JSON.parse(fs.readFileSync(marker, 'utf8'));
      if (previous.day === day && /^hms-[\w-]+$/.test(previous.name) && fs.existsSync(path.join(DIR, previous.name, 'manifest.json'))) return null;
    } catch { /* First full backup, or missing marker: create a new verified bundle. */ }
    const file = await createBackup({ dataDir: DATA_DIR, backupDir: DIR, keepBackups: backupKeep(), kind: 'daily' });
    fs.writeFileSync(marker, JSON.stringify({ day, name: path.basename(file) }));
    return file;
  } catch (e) {
    console.error('  daily backup failed:', e.message);
    return null;
  } finally { running = false; }
}

/**
 * When a copy of the backups was last taken off this computer: tools/pull-backup.mjs ("npm run backup:pull" on the
 * owner's computer) writes this note into the backup folder after a copy that was checked file by file.
 */
export function offsiteCopy() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(backupDir(), 'offsite-copy.json'), 'utf8'));
    if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(String(j.at || ''))) return null;
    return { at: String(j.at).slice(0, 19).replace('T', ' '), name: String(j.name || '').slice(0, 80), to: String(j.to || '').slice(0, 120) };
  } catch { return null; }
}

// a folder backup's real size (its own stat size is 0 on Windows)
function folderBytes(dir) {
  let n = 0;
  try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? folderBytes(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size; } catch { /* unreadable: count what we could */ }
  return n;
}

export function backupStatus() {
  const DIR = backupDir(), KEEP = backupKeep();
  try {
    const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.db') || (f.startsWith('hms-') && !f.endsWith('.partial') && fs.existsSync(path.join(DIR, f, 'manifest.json')))).map((f) => ({ name: f, st: fs.statSync(path.join(DIR, f)) }))
      .map(({ name, st }) => ({ name, size: st.isDirectory() ? folderBytes(path.join(DIR, name)) : st.size, at: localStamp(st.mtime) })).sort((a, b) => (a.at < b.at ? 1 : -1));
    return { folder: DIR, count: files.length, latest: files[0] || null, auto_kept: KEEP, files: files.slice(0, 40), offsite: offsiteCopy() };
  } catch { return { folder: DIR, count: 0, latest: null, auto_kept: KEEP, files: [] }; }
}

/** An explicit backup always captures current data, including referenced uploads. */
export async function manualBackup() {
  return createBackup({ dataDir: DATA_DIR, backupDir: backupDir(), keepBackups: 1000 });
}
