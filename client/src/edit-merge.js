/**
 * Two logins with the same record open.
 *
 * An edit window saves through saveEdit(): beside what it sends, it says what each of those details held in the record
 * the window was drawn from (`_was`). The server (`server/edit-merge.js`) keeps what another login saved meanwhile and
 * this window left alone; when both changed the same detail it answers `changed_meanwhile`, and the reader chooses
 * here whose value stays. Nothing a colleague saved is overwritten unseen.
 */
import { api } from './api.js';
import { esc, modal, fmtTime, fmtDate } from './ui.js';

/** What the record held for each detail the body sends. */
export function wasOf(record, body) {
  const was = {};
  for (const k of Object.keys(body || {})) if (record && k in record) was[k] = record[k] ?? '';
  return was;
}

/** The named fields of a form that no longer hold what `opened` held (both read with `read()`). */
export function changedFields(opened, now) {
  const out = {};
  for (const k of new Set([...Object.keys(opened), ...Object.keys(now)])) if (String(now[k] ?? '') !== String(opened[k] ?? '')) out[k] = now[k] ?? '';
  return out;
}

/**
 * Save an edit of `record`. Returns what the server returns. When the reader kept every value the other login had
 * saved and nothing of their own was left to send, nothing is sent and the record comes back marked `_kept_theirs`.
 * A reader who closes the question gets an error marked `cancelled`, which apiError() passes over in silence —
 * the edit window stays open as it was.
 */
export async function saveEdit(method, url, body, record) {
  const sent = { ...body };
  const was = wasOf(record, sent);
  for (let round = 0; round < 6; round++) {
    try { return await api[method](url, { ...sent, _was: was }); } catch (e) {
      const clashes = e?.payload?.error === 'changed_meanwhile' ? e.payload.clashes || [] : null;
      if (!clashes?.length) throw e;
      const pick = await whoseValue(e.payload);
      if (!pick) { const stop = new Error('not_saved'); stop.cancelled = true; throw stop; }
      for (const c of clashes) {
        if (pick === 'theirs') { delete sent[c.field]; delete was[c.field]; } else was[c.field] = c.theirs;
      }
      if (!Object.keys(sent).length) return { ...record, _kept_theirs: true };
    }
  }
  throw new Error('changed_meanwhile');
}

function whoseValue(p) {
  const when = p.at ? ` at ${fmtTime(p.at)}${fmtDate(p.at) === fmtDate(new Date()) ? '' : ` on ${fmtDate(p.at)}`}` : '';
  const one = p.clashes.length === 1;
  return new Promise((resolve) => {
    let answer = null;
    modal({
      title: 'Changed by someone else meanwhile', size: 'md', stack: true,
      body: `<p class="text-body-md">${p.by ? `<strong>${esc(p.by)}</strong>` : 'Another login'} saved ${one ? 'this detail' : 'these details'} of the same record${esc(when)}, while this window was open. Whose value stays?</p>
        <div class="table-wrap mt-3"><table class="tbl"><thead><tr><th>Detail</th><th>Saved meanwhile</th><th>Typed here</th></tr></thead>
        <tbody>${p.clashes.map((c) => `<tr><td class="font-medium">${esc(c.label)}</td><td>${esc(c.theirs_text || '— empty —')}</td><td>${esc(c.yours_text || '— empty —')}</td></tr>`).join('')}</tbody></table></div>
        <p class="text-body-sm text-on-surface-variant mt-3">Everything else you changed is saved either way.</p>`,
      footer: `<button class="btn-secondary" data-close>Cancel</button>
        <button class="btn-secondary" data-pick="theirs">Keep what was saved</button>
        <button class="btn-primary" data-pick="mine">Save what I typed</button>`,
      onMount(root, done) {
        root.querySelectorAll('[data-pick]').forEach((b) => { b.onclick = () => { answer = b.dataset.pick; done(); }; });
      },
      onClose: () => resolve(answer),
    });
  });
}
