// Work log: turns the team's Monday notes and the WhatsApp chats (exported to Drive) into short, client-safe entries.
// Same system as the Al Manakeesh dashboard, without stores. Entries live in data/worklog.json and are not rewritten
// once written, so the client always sees the same history.
// To hide an entry, set "hide": true on it in data/worklog.json. To fix wording, edit its "text".
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../lib.mjs';

const FILE = path.join(ROOT, 'data/worklog.json');
const read = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
export const CATS = ['ads', 'google_profile', 'website', 'crm', 'creative', 'reporting', 'request'];

const SYSTEM = (cfg) => `You keep the client-facing work log for ${cfg.name}, a heating and air conditioning company. The marketing agency is Flow Company.
You are given NEW notes from the agency's task board and its chats, plus the entries ALREADY in the log.
Write log entries only for concrete work the agency finished, scheduled or has in progress for ${cfg.name} (also called Fibid, Quality HVAC Solutions or Quality HVAC 365), and for client requests the agency delivered.
The team chats cover several clients. Ignore anything about any other business${cfg.worklog.exclude_match ? ` (${cfg.worklog.exclude_match.replace(/\|/g, ', ')})` : ''}. If a note does not clearly concern ${cfg.name}, write nothing for it.

Rules, all mandatory:
- Plain English a business owner understands. One sentence, at most 220 characters. Include the numbers given (how many ads, pages, reviews, contacts, keywords).
- Say what was done, not who did it. No names of people. No "we discussed", no meetings, no internal questions or instructions between team members.
- No budgets, prices, fees, spend amounts or cost figures. No criticism, blame, apologies or internal problems.
- Only facts stated in the notes. Never guess a number or a date.
- Status: "done" only if the note says it is done, live, fixed, sent or published. "scheduled" for things set to happen on a known date. "in_progress" for work started and not finished. Skip plans, ideas, options and things waiting on someone.
- If a note only repeats work already in the log, write nothing for it. If nothing qualifies, return [].
- A client request that was delivered: category "request", text like "Requested Dec 2, delivered Dec 3: swapped the stock photo for an American Standard furnace."
- date is the day the work happened if the note says so, otherwise the note's own date. Format YYYY-MM-DD.
- category is one of: ads (Google Ads, Local Services Ads, Meta ads), google_profile (Google Business Profiles, reviews), website (sites, SEO, pages), crm (automations, texting, review requests, call routing, Housecall Pro and GoHighLevel setup), creative (videos, photos, ad designs), reporting (reports, dashboards), request.

Return ONLY a JSON array of objects: {"date","category","status","text","source"} where source is the id of the note the entry came from.`;

async function ask(cfg, existing, notes) {
  const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6', max_tokens: 4000, temperature: 0, system: SYSTEM(cfg),
      messages: [{ role: 'user', content: `ALREADY IN THE LOG:\n${existing.map((e) => `- ${e.date} ${e.text}`).join('\n') || '(nothing yet)'}\n\nNEW NOTES:\n${notes.map((n) => `### id=${n.id} | ${n.at.slice(0, 10)} | ${n.label}\n${n.text}`).join('\n\n')}` }] }) });
  if (!res.ok) throw new Error(`Anthropic ${res.status} ${(await res.text()).slice(0, 160)}`);
  const j = await res.json();
  const txt = (j.content || []).map((c) => c.text || '').join('');
  const a = txt.indexOf('['), b = txt.lastIndexOf(']');
  return a >= 0 && b > a ? JSON.parse(txt.slice(a, b + 1)) : [];
}

// A second, mechanical screen in case the model lets something through.
const BLOCK = /\$\s?\d|\bbudget|\binvoice|\bfee\b|\bsalam\b|\binshallah\b|@\w/i;
export function clean(cfg, raw, validSources) {
  const ex = cfg.worklog.exclude_match ? new RegExp(cfg.worklog.exclude_match, 'i') : null, out = [];
  for (const e of Array.isArray(raw) ? raw : []) {
    if (!e || typeof e.text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.date || '')) continue;
    const text = e.text.trim().replace(/\s+/g, ' ');
    if (!text || text.length > 260 || BLOCK.test(text) || (ex && ex.test(text))) continue;
    if (validSources && !validSources.has(e.source)) continue;
    out.push({ date: e.date, cat: CATS.includes(e.category) ? e.category : 'website', status: ['done', 'scheduled', 'in_progress'].includes(e.status) ? e.status : 'done', text, src: e.source });
  }
  return out;
}

export async function refresh(cfg, mondayUpdates, chatMessages, notes) {
  const log = read(FILE, null) || { entries: [], processed: [], monday_after: cfg.worklog.start || '', whatsapp_after: cfg.worklog.start || '' };
  log.processed = log.processed || []; const seen = new Set(log.processed);
  const fresh = [];
  for (const u of mondayUpdates || []) {
    if (seen.has(u.id) || u.at <= (log.monday_after || '')) continue;
    if (!u.team) { seen.add(u.id); continue; } // manager instructions and questions never reach the model
    fresh.push({ id: u.id, at: u.at, label: `task board note on "${u.item}" (${u.board})${u.status ? `, task status: ${u.status}` : ''}`, text: u.text });
  }
  for (const m of chatMessages || []) {
    if (seen.has(m.id) || m.at <= (log.whatsapp_after || '')) continue;
    if (m.text.length < 25) { seen.add(m.id); continue; }
    fresh.push({ id: m.id, at: m.at, label: m.kind === 'client' ? (m.from === 'client' ? 'client chat, message FROM THE CLIENT' : 'client chat, message from the agency') : 'agency team chat (several clients)', text: m.text.slice(0, 4000) });
  }
  fresh.sort((a, b) => (a.at < b.at ? -1 : 1));
  let added = 0, failed = false;
  const cap = cfg.worklog.per_run || 200;
  if (fresh.length && process.env.ANTHROPIC_API_KEY) {
    for (let i = 0; i < fresh.length && i < cap; i += 20) {
      const batch = fresh.slice(i, i + 20);
      try {
        const got = clean(cfg, await ask(cfg, log.entries.filter((e) => !e.hide).slice(-80), batch), new Set(batch.map((b) => b.id)));
        for (const e of got) { log.entries.push({ id: 'e' + (Date.now().toString(36) + Math.random().toString(36).slice(2, 6)), ...e }); added++; }
        batch.forEach((b) => seen.add(b.id));
      } catch (e) { failed = true; console.warn('worklog: ' + e.message); break; }
    }
  }
  log.processed = [...seen].slice(-8000);
  log.entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  fs.writeFileSync(FILE, JSON.stringify(log));
  const waiting = fresh.length && !process.env.ANTHROPIC_API_KEY;
  const left = Math.max(0, fresh.length - cap);
  notes.push(`Work log: ${log.entries.filter((e) => !e.hide).length} entries${added ? `, ${added} new this run` : ''}.${left ? ` ${left} older notes are queued for the next runs.` : ''}${waiting ? ' New notes are waiting: ANTHROPIC_API_KEY is missing.' : ''}${failed ? ' Some notes could not be read this time and will be retried.' : ''}`);
  return log.entries.filter((e) => !e.hide).map(({ id, date, cat, status, text, approx }) => ({ id, date, cat, status, text, approx: approx ? 1 : 0 }));
}
