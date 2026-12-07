// Pull → transform → encrypt → public/data.enc.json
// Preview with fake data: FIXTURE=1 NO_ENCRYPT=1 node scripts/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { ROOT, localDay, addDays, config } from './lib.mjs';
import { transform } from './transform.mjs';

const today = localDay(Date.now());
const lsaSpend = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/lsa-spend.json'), 'utf8'));
let raw, notes = [];

if (process.env.FIXTURE) {
  const { makeFixture } = await import('./fixture.mjs');
  raw = makeFixture(today);
  Object.assign(lsaSpend.months, raw.lsa);
} else {
  const { pullHCP, pullGHL, pullWindsor, sourceNotes } = await import('./sources.mjs');
  console.log('Pulling Housecall Pro…'); const hcp = await pullHCP();
  console.log(`  ${hcp.jobs.length} jobs, ${hcp.estimates.length} estimates, ${hcp.customers.length} customers, ${hcp.leads.length} leads`);
  // GoHighLevel: history only (older call and form sources, the texting campaign). Skipped when switched off.
  let ghl = {};
  if ((config.ghl.history_until || config.ghl.count_calls) && process.env.GHL_TOKEN) {
    console.log('Pulling GoHighLevel history…');
    try { ghl = await pullGHL(today); console.log(`  ${ghl.contacts.length} contacts`); }
    catch (e) { sourceNotes.push(`GoHighLevel history unavailable (${e.message.slice(0, 120)}); older customers without an HCP source show as not captured.`); }
  }
  console.log('Pulling Windsor…'); const win = await pullWindsor(config.history_start, today);
  raw = { hcp, ghl, win }; notes = sourceNotes;
}

// Meta lead forms: merge today's pull into data/meta-forms.json (hashed contacts only), committed back by the workflow.
const { mergeFormCache } = await import('./metaforms.mjs');
const metaForms = mergeFormCache(raw.win?.metaForms || raw.metaForms || [], today);
// names from today's pull only (never stored in the repo); the page is encrypted, the cache holds no names
const formNames = Object.fromEntries((raw.win?.metaForms || []).filter((r) => r.id && (r.full_name || r.name)).map((r) => [String(r.id), String(r.full_name || r.name).trim()]));
if (raw.win) delete raw.win.metaForms; // raw rows hold phone numbers; never pass them on
const data = transform({ ...raw, lsaSpend, today, notes, metaForms, formNames });
// Work done: the team's Monday notes and the WhatsApp chats, written up as short client-facing entries
{
  const wl = path.join(ROOT, 'data/worklog.json');
  if (process.env.FIXTURE) { const { workFixture } = await import('./fixture.mjs'); data.work = workFixture(today); }
  else {
    const Monday = await import('./work/monday.mjs'), Drive = await import('./work/drive.mjs'), Worklog = await import('./work/worklog.mjs');
    const safe = async (label, fn) => { try { return await fn(); } catch (e) { data.meta.notes.push(`${label}: ${e.message.slice(0, 200)}`); return null; } };
    const mondayUpdates = await safe('Monday', () => Monday.updates(config));
    if (mondayUpdates === null && !process.env.MONDAY_API_TOKEN) data.meta.notes.push('Monday: MONDAY_API_TOKEN is missing, so task notes are not read.');
    const drive = await safe('WhatsApp export (Google Drive)', () => Drive.chats(config));
    let messages = [];
    if (drive) {
      for (const f of drive.files) messages = messages.concat(Drive.parseChat(f.text, f.kind, config.drive.client_senders));
      if (drive.missing.length) data.meta.notes.push(`Chat export: could not find ${drive.missing.join(', ')} in the Drive folder. Check it is shared with ${drive.email}.`);
    } else if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON) data.meta.notes.push('Chat export: GOOGLE_SERVICE_ACCOUNT_JSON is missing, so the chats are not read.');
    data.work = (await safe('Work log', () => Worklog.refresh(config, mondayUpdates, messages, data.meta.notes)))
      || ((() => { try { return JSON.parse(fs.readFileSync(wl, 'utf8')).entries.filter((e) => !e.hide); } catch { return []; } })());
  }
}
for (const c of data.checks || []) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
for (const n of data.meta.notes) console.log('NOTE:', n);
if (data.meta.missingLsa.length) console.log('NOTE: LSA spend missing for', data.meta.missingLsa.join(', '));

// leak guard: the page carries names but never an email or phone number.
// Scrub any that slipped into a text field (a GHL contact named by its email, a source like "Call 708…").
const EMAIL = /[^\s@"]+@[^\s@"]+\.[a-z]{2,}/gi, PHONE = /\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
let scrubbed = 0;
const scrub = (v) => { if (typeof v !== 'string' || v.startsWith('http')) return v; const w = v.replace(EMAIL, '[email]').replace(PHONE, '[phone]'); if (w !== v) scrubbed++; return /^\s*\[(email|phone)\]\s*$/.test(w) ? 'Contact' : w; };
// walk every string in the output (lists, campaigns, audit, technician names...)
const walk = (o) => { if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) o[i] = typeof o[i] === 'string' ? scrub(o[i]) : (walk(o[i]), o[i]); } else if (o && typeof o === 'object') { for (const k of Object.keys(o)) { if (typeof o[k] === 'string') o[k] = scrub(o[k]); else walk(o[k]); } if (o.techs) for (const k of Object.keys(o.techs)) { const s = scrub(k); if (s !== k) { o.techs[s] = o.techs[k]; delete o.techs[k]; } } } };
walk(data);
if (scrubbed) console.log(`NOTE: removed ${scrubbed} emails or phone numbers from names and source labels`);
const json = JSON.stringify(data);
const bad = [];
json.replace(/"(\w+)":"([^"]*)"/g, (m, k, v) => { if (!v.startsWith('http') && (EMAIL.test(v) || /\b\d{10}\b/.test(v))) bad.push(k); EMAIL.lastIndex = 0; return m; });
if (bad.length) throw new Error(`Output still has an email or phone number in field(s): ${[...new Set(bad)].join(', ')}. Stopping.`);

// Counts-only summary on the run page (Actions → run → Summary). No names.
if (process.env.GITHUB_STEP_SUMMARY) {
  const a = data.audit, at = data.attribution, sn = data.snapshot;
  const lines = [
    '## Data check', '',
    `Pulled: ${a.contacts} GHL contacts, ${a.opportunities} opportunities, ${a.conversations} conversations, ${a.messages} messages (${a.callMessages} call records).`, '',
    `**New HCP customers since ${data.marketingStart}:** no source ${at.not_captured}, first record before ${data.trackingStart} with no source ${at.before_tracking}. Existing customers: ${at.existing + at.imported} (${at.imported} from bulk imports, ${at.returning} came back through a paid source).`, '',
    '### Checks', '', ...(data.checks || []).map((c) => `- ${c.ok ? '✅' : '❌'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`), '',
    `**Open estimates:** ${sn.estimates.open} worth $${sn.estimates.value.toLocaleString()}.`, '',
    ...data.meta.notes.map((n) => `- ${n}`), '',
    `### HCP lead source values since ${data.marketingStart}`, '', 'Every lead source on a customer, lead, job or estimate, and the channel it counts as.', '', '| Source value | Records | Counted as |', '|---|---|---|',
    ...a.rawSources.map(([k, v, ch]) => `| ${String(k).replace(/\|/g, '/')} | ${v} | ${ch} |`),
  ];
  // Revenue by channel since marketing start (totals only, no names)
  const startIdx = Math.max(0, data.days.findIndex((d) => d >= data.marketingStart));
  const sumFrom = (arr) => (arr || []).slice(startIdx).reduce((x, y) => x + y, 0);
  const usd = (v) => `$${Math.round(v).toLocaleString()}`;
  const allRev = sumFrom(data.daily.rev.total);
  const lsaSince = Object.entries(data.lsa || {}).filter(([m]) => m >= data.marketingStart.slice(0, 7)).reduce((x, [, v]) => x + (typeof v === 'number' ? v : 0), 0);
  const rows = data.sources.map((ch) => {
    const rv = sumFrom(data.daily.revBy[ch]), cu = sumFrom(data.daily.newBy[ch]);
    if (!rv && !cu) return null;
    const sp = ch === 'LSA' ? lsaSince : data.daily.spend[ch] ? sumFrom(data.daily.spend[ch]) : null;
    return `| ${ch} | ${cu} | ${usd(rv)} | ${allRev ? ((rv / allRev) * 100).toFixed(1) + '%' : '–'} | ${sp != null ? usd(sp) : '–'} | ${sp ? (rv / sp).toFixed(1) + 'x' : '–'} |`;
  }).filter(Boolean);
  lines.push('', `### Revenue by channel since ${data.marketingStart} (completed HCP jobs)`, '',
    '| Source | New customers | Revenue | Share | Spend | ROAS |', '|---|---|---|---|---|---|',
    ...rows, `| **All completed jobs** |  | **${usd(allRev)}** | 100% |  |  |`, '',
    `Google Ads = Search only (LSA split out). "Returning via ads" = past customers who came back through a paid lead; their jobs after that lead, kept out of channel ROAS. "Before tracking" = first Housecall Pro record before ${data.trackingStart}, with no source. LSA spend counts only months entered in data/lsa-spend.json.`);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
}
const out = path.join(ROOT, 'public');
if (process.env.NO_ENCRYPT) {
  fs.writeFileSync(path.join(out, 'data.json'), json);
  console.log('Wrote public/data.json (unencrypted preview)');
} else {
  const pass = (process.env.DASHBOARD_KEY || '').trim();
  if (!pass) throw new Error('DASHBOARD_KEY is not set.');
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(pass, salt, 200000, 32, 'sha256');
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(zlib.gzipSync(json)), c.final(), c.getAuthTag()]);
  fs.writeFileSync(path.join(out, 'data.enc.json'), JSON.stringify({ v: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64') }));
  try { fs.unlinkSync(path.join(out, 'data.json')); } catch {}
  console.log(`Wrote public/data.enc.json (${(ct.length / 1024).toFixed(0)} KB)`);
}
