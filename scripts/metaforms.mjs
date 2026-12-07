// Meta lead forms, kept past Meta's 90-day window in data/meta-forms.json.
// Phone and email are stored only as salted hashes: enough to match a GHL contact, never readable.
// The repo is private, but the cache is committed back by the bot, so it must hold no contact details.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.mjs';

export const FORM_SALT = 'qhvac-forms';
export const contactKey = (v, salt = FORM_SALT) => (v ? crypto.createHash('sha256').update(`${salt}|${v}`).digest('hex').slice(0, 24) : '');
const phone10 = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const low = (s) => String(s ?? '').trim().toLowerCase();

export function formRowsForCache(rows) {
  return (rows || []).filter((r) => r.id).map((r) => {
    const ph = phone10(r.phone_number || r.phone), em = low(r.email);
    return { id: String(r.id), created_time: r.created_time || r.date || '', campaign: r.campaign || '', ad_name: r.ad_name || '', form_name: r.form_name || '',
      ph: ph ? contactKey(ph) : '', em: em.includes('@') ? contactKey(em) : '' };
  });
}

const FILE = path.join(ROOT, 'data/meta-forms.json');
// Merge today's pull into the saved history; keep 400 days. Returns the merged rows.
export function mergeFormCache(fresh, today) {
  let cache = { rows: [] };
  try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
  const byId = new Map((cache.rows || []).map((r) => [r.id, r]));
  for (const r of formRowsForCache(fresh)) byId.set(r.id, r);
  const keepFrom = new Date(Date.parse(today) - 400 * 864e5).toISOString().slice(0, 10);
  const rows = [...byId.values()].filter((r) => String(r.created_time).slice(0, 10) >= keepFrom).sort((a, b) => String(a.created_time).localeCompare(String(b.created_time)));
  fs.writeFileSync(FILE, JSON.stringify({ note: 'Meta lead-form rows kept past the Meta 90-day limit. Phone and email are salted hashes.', rows }, null, 1));
  return rows;
}
