import { config, localDay, localWeekdayHour, month, addDays, dayRange, daysBetween, phone10, email, rx } from './lib.mjs';
import { attribute, lookupValue, tagCounts, CHANNELS, NOT_LEAD } from './attribution.mjs';
import { contactKey, FORM_SALT } from './metaforms.mjs';

const JT = config.job_types.map((t) => ({ ...t, re: rx(t.match) }));
const PAID = Object.keys(CHANNELS).filter((k) => CHANNELS[k].paid);
const LEAD_CHANNELS = Object.keys(CHANNELS);
const TYPES = [...JT.map((t) => t.name), 'Other'];
const FLOW = config.flow_channels || {};
const num = (x) => (x == null || x === '' ? 0 : Number(x) || 0);
const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// ---------- helpers ----------
// The values GHL holds about where a contact came from, most specific first. Tags count only when the tag itself is a
// listed source value (e.g. "meta ads - form"); a bulk tag like the tune-up campaign tag never decides a source.
function sourceValues(c) {
  const cf = (c.customFields || c.customField || []).filter((f) => /source|referr|how did you hear/i.test(String(f.name || f.fieldKey || f.key || ''))).map((f) => ({ field: 'Lead source field', value: f.value ?? f.field_value })).filter((v) => typeof v.value === 'string');
  return [
    ...cf,
    { field: 'Contact source', value: c.source },
    ...(c._oppSources || []).map((v) => ({ field: 'Opportunity source', value: v })),
    ...(c.tags || []).filter(tagCounts).map((t) => ({ field: 'Tag', value: t })),
  ].filter((v) => String(v.value || '').trim());
}
const rawSource = (c) => String(sourceValues(c)[0]?.value || (c.attributionSource || {}).medium || '(blank)');
const jobText = (j) => [j.job_fields?.job_type?.name, j.description, j.name, ...(j.tags || []), ...(j.line_items || []).map((l) => l.name)].filter(Boolean).join(' ');
function jobType(j) { const t = jobText(j); for (const x of JT) if (x.re.test(t)) return x.name; return 'Other'; }
const amount = (v) => num(v) / (config.hcp.amounts_in_cents ? 100 : 1);
const status = (j) => String(j.work_status || '').toLowerCase();
const isDone = (j) => /complete/.test(status(j));
const isCancel = (j) => /cancel/.test(status(j));
const doneAt = (j) => j.work_timestamps?.completed_at || j.schedule?.scheduled_end || j.updated_at || j.created_at;
function customerKeys(c = {}) {
  const ph = [c.mobile_number, c.home_number, c.work_number, c.phone].map(phone10).filter(Boolean);
  return { ph, em: email(c.email), nm: nameKey(c.first_name, c.last_name) };
}
const nameKey = (f, l) => { const k = `${f || ''} ${l || ''}`.toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim(); return k.includes(' ') ? k : null; };
const hcpName = (c = {}) => [c.first_name, c.last_name].filter(Boolean).join(' ') || c.company || 'Customer';
const ghlName = (c = {}) => c.contactName || [c.firstName, c.lastName].filter(Boolean).join(' ') || c.companyName || 'Contact';
const HCP = 'https://pro.housecallpro.com/app';
export const HCP_BASE = HCP;
// link templates come from config so they can match the account's real web addresses
const hcpLink = (kind, id) => { const tpl = config.hcp.links?.[kind]; return tpl && id ? tpl.replace('{id}', encodeURIComponent(id)) : null; };

export function transform({ hcp, ghl, win, lsaSpend, today, notes = [], metaForms = [], formNames = {} }) {
  ghl = ghl || {}; // GoHighLevel is optional: history and the texting campaign only
  const tz = config.timezone;
  const from = config.history_start;
  const days = dayRange(from, today);
  const idx = Object.fromEntries(days.map((d, i) => [d, i]));
  const zeros = () => new Array(days.length).fill(0);
  const put = (arr, day, v = 1) => { const i = idx[day]; if (i != null) arr[i] += v; };
  const months = [...new Set(days.map(month))];

  // ======================= HCP: jobs & revenue =======================
  const jobs = (hcp.jobs || []).filter((j) => !isCancel(j));
  const byCust = new Map();
  for (const j of jobs) {
    const cid = j.customer?.id || j.customer_id; if (!cid) continue;
    if (!byCust.has(cid)) byCust.set(cid, { id: cid, jobs: [], keys: customerKeys(j.customer), name: hcpName(j.customer) });
    byCust.get(cid).jobs.push(j);
  }
  const custRec = new Map((hcp.customers || []).map((c) => [c.id, c]));
  for (const c of byCust.values()) {
    const full = custRec.get(c.id); if (!full) continue;
    const k = customerKeys(full);
    c.keys = { ph: [...new Set([...c.keys.ph, ...k.ph])], em: c.keys.em || k.em, nm: c.keys.nm || k.nm };
    if (c.name === 'Customer') c.name = hcpName(full);
    c.leadSource = full.lead_source || null;
  }
  const rev = { total: zeros() }; const cnt = { total: zeros() };
  for (const t of TYPES) { rev[t] = zeros(); cnt[t] = zeros(); }
  const newCustomers = zeros();
  const firstDone = new Map();
  for (const [cid, c] of byCust) {
    const done = c.jobs.filter(isDone).map((j) => ({ j, day: localDay(doneAt(j)), type: jobType(j), amt: amount(j.total_amount) })).sort((a, b) => (a.day < b.day ? -1 : 1));
    c.done = done;
    c.created = c.jobs.map((j) => localDay(j.created_at)).filter(Boolean).sort();
    if (done.length) { firstDone.set(cid, done[0].day); put(newCustomers, done[0].day); }
    for (const d of done) { put(rev.total, d.day, d.amt); put(rev[d.type], d.day, d.amt); put(cnt.total, d.day); put(cnt[d.type], d.day); }
  }

  // repeat / pull-through / win-back
  const winList = [];
  let withJob = 0, repeat = 0, tune = 0, tuneConv = 0, tuneConvRev = 0, wb12 = 0, wb24 = 0;
  for (const c of byCust.values()) {
    if (!c.done.length) continue;
    withJob++; if (c.done.length > 1) repeat++;
    const last = c.done[c.done.length - 1].day;
    const age = daysBetween(last, today);
    if (age >= 365 && age < 730) wb12++; else if (age >= 730) wb24++;
    if (age >= 365) winList.push({ n: c.name, last: last, ltv: Math.round(c.done.reduce((x, d) => x + d.amt, 0)), jobs: c.done.length, h: hcpLink('customer', c.id) });
    for (const t of c.done.filter((d) => d.type === 'Tune-up' && daysBetween(d.day, today) >= 30)) {
      tune++;
      const hit = c.done.find((d) => (d.type === 'Repair' || d.type === 'Replacement') && d.day > t.day && daysBetween(t.day, d.day) <= 120);
      if (hit) { tuneConv++; tuneConvRev += hit.amt; }
    }
  }
  
  const schedule = dayRange(today, addDays(today, 13)).map((d) => ({ d, n: 0 }));
  const sIdx = Object.fromEntries(schedule.map((s, i) => [s.d, i]));
  for (const j of jobs) { const d = localDay(j.schedule?.scheduled_start); if (d in sIdx && !isDone(j)) schedule[sIdx[d]].n++; }

  // open estimates
  // open estimate: sent in the last 90 days, no option approved or declined, not cancelled,
  // and no job booked for that customer after it (a booked job means it was won another way)
  let estOpen = 0, estValue = 0, estAged = 0; const estList = [];
  for (const e of hcp.estimates || []) {
    const opts = e.options || [];
    const st = opts.map((o) => String(o.approval_status || o.status || '').toLowerCase());
    if (/cancel|complete|lost|archiv|declin/.test(String(e.work_status || e.status || '').toLowerCase())) continue;
    if (st.some((x) => /approved|declin|expired/.test(x))) continue;
    const created = localDay(e.created_at); if (!created || daysBetween(created, today) > 90) continue;
    const cid = e.customer?.id || e.customer_id; const cust = cid && byCust.get(cid);
    if (cust && cust.created.some((d) => d > created)) continue;
    const v = Math.max(0, ...opts.map((o) => amount(o.total_amount)));
    estOpen++; estValue += v; if (daysBetween(created, today) > 30) estAged++;
    // the web app addresses estimates by a "best_" id; the API id can differ, so fall back to the customer profile
    const webId = [e.id, e.estimate_id, ...opts.map((o) => o.id)].find((x) => /^best_/.test(String(x || '')));
    estList.push({ n: cust?.name || hcpName(e.customer), d: created, v: Math.round(v), u: webId ? hcpLink('estimate', webId) : null, h: cid ? hcpLink('customer', cid) : null });
  }
  estList.sort((a, b) => b.v - a.v);
  { const ex = (hcp.estimates || [])[0]; if (ex) notes.push(`Estimate id format: ${String(ex.id || '').split('_')[0]}_…, option ids ${[...new Set((ex.options || []).map((o) => String(o.id || '').split('_')[0]))].join('/') || 'none'}_…`); }
  const unsched = (hcp.jobs || []).filter((j) => /needs scheduling|unscheduled/.test(status(j)) && daysBetween(localDay(j.created_at) || today, today) <= 120)
    .map((j) => ({ n: hcpName(j.customer), d: localDay(j.created_at), t: jobType(j), u: hcpLink('job', j.id) })).sort((a, b) => (a.d < b.d ? 1 : -1));

  // ======================= Leads & attribution: Housecall Pro first =======================
  // Housecall Pro is the source of truth for leads and customers. A lead is a new person entering HCP: a customer
  // record created in the range (customer, lead, job or estimate, whichever came first). Its source is decided once
  // by scripts/attribution.mjs from what HCP holds, in a fixed order:
  //   1. a Meta lead form matched by phone or email (Windsor), no later than 2 days after the customer was created
  //   2. the HCP lead source on the lead, the customer, the first job or the first estimate, looked up in
  //      config.source_values (exact values only; anything not listed shows as "Not yet sorted")
  //   3. only when HCP holds no source and the customer predates config.ghl.history_until: the GoHighLevel contact
  //      with the same phone or email, from when GHL tracked calls (history only, never used for new leads)
  // The customer's revenue is credited to the same channel, so leads and customers always come from one list.
  const HIST = config.ghl?.history_until || null;
  const gLink = (id) => (ghl?.locationId && id ? `${config.ghl.app_base}/v2/location/${ghl.locationId}/contacts/detail/${id}` : null);
  const people = new Map(); // HCP customer id -> person
  const person = (cid, rec) => {
    let p = people.get(cid);
    if (!p) { p = { id: cid, rec: rec || custRec.get(cid) || null, dates: [], times: [], vals: [], keys: { ph: [], em: '' }, name: null, jobDays: [], estDays: [], doneDays: [] }; people.set(cid, p); }
    if (rec && !p.rec) p.rec = rec;
    return p;
  };
  const stamp = (p, t) => { const d = localDay(t); if (d) { p.dates.push(d); p.times.push(t); } };
  for (const c of hcp.customers || []) { const p = person(c.id, c); stamp(p, c.created_at); if (c.lead_source) p.vals.push({ field: 'HCP customer lead source', value: c.lead_source, d: localDay(c.created_at) }); for (const t of c.tags || []) if (tagCounts(t)) p.vals.push({ field: 'HCP tag', value: t }); }
  for (const l of hcp.leads || []) {
    const cid = l.customer?.id || l.customer_id; if (!cid) continue;
    const p = person(cid, l.customer && !custRec.get(cid) ? l.customer : null); stamp(p, l.created_at);
    if (l.lead_source) p.vals.push({ field: 'HCP lead', value: l.lead_source, d: localDay(l.created_at) });
  }
  for (const j of hcp.jobs || []) {
    const cid = j.customer?.id || j.customer_id; if (!cid) continue;
    const p = person(cid, null); stamp(p, j.created_at); const d = localDay(j.created_at); if (d) p.jobDays.push(d);
    if (j.lead_source) p.vals.push({ field: 'HCP job lead source', value: j.lead_source, d });
    if (!isCancel(j) && isDone(j)) { const dd = localDay(doneAt(j)); if (dd) p.doneDays.push(dd); }
  }
  for (const e of hcp.estimates || []) {
    const cid = e.customer?.id || e.customer_id; if (!cid) continue;
    const p = person(cid, null); stamp(p, e.created_at); const d = localDay(e.created_at); if (d) p.estDays.push(d);
    if (e.lead_source) p.vals.push({ field: 'HCP estimate lead source', value: e.lead_source, d });
  }
  for (const p of people.values()) {
    const bc = byCust.get(p.id); const k = p.rec ? customerKeys(p.rec) : { ph: [], em: '', nm: '' };
    p.keys = { ph: [...new Set([...(bc?.keys.ph || []), ...k.ph])], em: bc?.keys.em || k.em };
    p.name = bc?.name && bc.name !== 'Customer' ? bc.name : p.rec ? hcpName(p.rec) : 'Customer';
    const order = p.dates.map((d, i) => [d, p.times[i]]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    p.created = order[0]?.[0] || null; p.createdAt = order[0]?.[1] || null;
    p.vals.sort((a, b) => (String(a.d || '9') < String(b.d || '9') ? -1 : 1)); // earliest record's source first
    p.jobDays.sort(); p.estDays.sort(); p.doneDays.sort();
  }
  // Customers loaded in bulk when the account was set up are past customers, not leads.
  const perDay = {}; for (const p of people.values()) if (p.created) perDay[p.created] = (perDay[p.created] || 0) + 1;
  const importDays = new Set(Object.entries(perDay).filter(([, n]) => n >= (config.hcp_import_threshold || 40)).map(([d]) => d));
  if (importDays.size) notes.push(`HCP bulk imports (counted as existing customers, not leads): ${[...importDays].sort().map((d) => `${d} ${perDay[d]}`).join(', ')}.`);

  // Meta lead forms by hashed phone/email
  const fbByKey = new Map();
  for (const f of metaForms || []) for (const k of [f.ph, f.em]) if (k) { const cur = fbByKey.get(k); if (!cur || f.created_time < cur.created_time) fbByKey.set(k, f); }
  const formFor = (p) => { for (const ph of p.keys.ph) { const f = fbByKey.get(contactKey(ph, FORM_SALT)); if (f) return f; } return p.keys.em ? fbByKey.get(contactKey(p.keys.em, FORM_SALT)) || null : null; };

  // GoHighLevel history (read-only): contacts with a source, by phone and email
  const gByPhone = new Map(), gByEmail = new Map();
  if (HIST) for (const c of ghl?.contacts || []) {
    const d = localDay(c.dateAdded || c.dateCreated); if (!d || d > HIST) continue;
    const A = attribute({ created: d, form: null, values: sourceValues(c), attribution: c.attributionSource || {}, lastAttribution: c.lastAttributionSource || {}, tags: c.tags || [] });
    if (A.notLead || !CHANNELS[A.channel] || A.channel === 'Source not captured' || A.channel === 'Not yet sorted') continue;
    const o = { d, ch: A.channel, raw: String(A.value || '').slice(0, 40), id: c.id };
    const add = (m, k) => { if (k) (m.get(k) || m.set(k, []).get(k)).push(o); };
    add(gByPhone, phone10(c.phone), o); add(gByEmail, email(c.email), o);
  }
  // Meta lead forms that reached Housecall Pro at all (any customer with the same phone or email)
  const metaFormReach = (() => {
    const hk = new Set(); for (const p of people.values()) { for (const ph of p.keys.ph) hk.add(contactKey(ph, FORM_SALT)); if (p.keys.em) hk.add(contactKey(p.keys.em, FORM_SALT)); }
    const forms = zeros(), reached = zeros();
    const byKey = new Map(); for (const p of people.values()) { for (const ph of p.keys.ph) byKey.set(contactKey(ph, FORM_SALT), p); if (p.keys.em) byKey.set(contactKey(p.keys.em, FORM_SALT), p); }
    const list = [];
    for (const f of metaForms || []) {
      const d = localDay(f.created_time); put(forms, d);
      const p = (f.ph && byKey.get(f.ph)) || (f.em && byKey.get(f.em)) || null; if (p) put(reached, d);
      list.push({ n: formNames[f.id] || 'Name not kept', d, form: f.form_name || '', ad: f.ad_name || '', camp: f.campaign || '', h: p ? hcpLink('customer', p.id) : null, inHcp: !!p, noContact: !f.ph && !f.em });
    }
    return { forms, reached, list: list.sort((a, b) => (a.d < b.d ? 1 : -1)) };
  })();
  { const a = metaFormReach.forms.reduce((x, y) => x + y, 0), b = metaFormReach.reached.reduce((x, y) => x + y, 0); if (a) notes.push(`Meta lead forms: ${a} on file, ${b} found in Housecall Pro by phone or email, ${a - b} not found${metaFormReach.list.filter((x) => x.noContact).length ? ` (${metaFormReach.list.filter((x) => x.noContact).length} had no phone or email to match on)` : ''}.`); }
  const ghlFor = (p) => {
    if (!HIST || !p.created || p.created > HIST) return null;
    const c = [...p.keys.ph.flatMap((x) => gByPhone.get(x) || []), ...(gByEmail.get(p.keys.em) || [])]
      .filter((o) => daysBetween(o.d, p.created) <= 365 && daysBetween(p.created, o.d) <= 7).sort((a, b) => (a.d < b.d ? -1 : 1));
    return c[0] || null;
  };

  const decide = (p) => {
    const f = formFor(p);
    const A = attribute({ created: p.created, form: f ? { day: localDay(f.created_time), campaign: f.campaign, ad: f.ad_name, form: f.form_name } : null, values: p.vals, attribution: {}, lastAttribution: {}, tags: [] });
    if (A.notLead) return A;
    if (A.channel === 'Source not captured') { const g = ghlFor(p); if (g) return { channel: g.ch, by: 'GHL history', value: g.raw, evidence: [], conflicts: [], ghl: g }; }
    return A;
  };

  const start = config.marketing_start || from;
  const trackStart = FLOW.start || start;
  const SOURCES = [...LEAD_CHANNELS, 'Before tracking', 'Returning via ads', 'Existing customers'];
  const leadsDaily = Object.fromEntries(LEAD_CHANNELS.map((n) => [n, zeros()]));
  const revBy = Object.fromEntries(SOURCES.map((n) => [n, zeros()]));
  const newBy = Object.fromEntries(SOURCES.map((n) => [n, zeros()]));
  const cohorts = {}; const cell = (m, ch) => ((cohorts[m] ||= {})[ch] ||= { leads: 0 });
  const custCohorts = {};
  const leadList = [], credited = [];
  const leadHeat = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const stepCount = {}, notLeadWhy = {}, unsortedVals = new Map(), viaN = {};
  let conflictN = 0, dupes = 0, existingLeads = 0;
  const seenKey = new Map(); const dupIds = new Set(); const repeatN = {};
  const isCredit = (ch) => ch && LEAD_CHANNELS.includes(ch) && ch !== 'Source not captured' && ch !== 'Not yet sorted';
  const how = { existing: 0, imported: 0, returning: 0, not_captured: 0, before_tracking: 0 };

  for (const p of [...people.values()].sort((a, b) => String(a.created).localeCompare(String(b.created)))) {
    if (!p.created) continue;
    const bc = byCust.get(p.id);
    const firstDoneDay = bc?.done?.[0]?.day || null;
    const imported = importDays.has(p.created);
    const existing = imported || (firstDoneDay && firstDoneDay < start) || p.created < from;
    const A = existing ? null : decide(p);
    if (A?.unsorted) unsortedVals.set(A.unsorted.value, (unsortedVals.get(A.unsorted.value) || 0) + 1);

    // ---- leads ----
    if (!existing && A && !A.notLead && p.created >= from) {
      const keys = [...p.keys.ph, p.keys.em].filter(Boolean);
      const prior = keys.map((k) => seenKey.get(k)).find((x) => x && daysBetween(x.d, p.created) <= 60);
      if (prior) { dupes++; dupIds.add(p.id); }
      else {
        const ch = A.channel;
        stepCount[A.by] = (stepCount[A.by] || 0) + 1; if (A.conflicts?.length) conflictN++;
        put(leadsDaily[ch], p.created); cell(month(p.created), ch).leads++;
        if (p.createdAt && daysBetween(p.created, today) <= 90) { const [wd, hr] = localWeekdayHour(p.createdAt); leadHeat[wd][hr]++; }
        const booked = p.jobDays.some((d) => d >= p.created), est = p.estDays.some((d) => d >= p.created);
        if (daysBetween(p.created, today) <= 400) leadList.push({ n: p.name, d: p.created, ch, by: A.by, raw: String(A.value || '—').slice(0, 40), g: A.ghl ? gLink(A.ghl.id) : null, h: hcpLink('customer', p.id), b: booked, e: est, done: p.doneDays.some((d) => d >= p.created) });
        for (const k of keys) seenKey.set(k, { d: p.created });
      }
    } else if (existing && [...p.jobDays, ...p.estDays].some((d) => d >= start)) existingLeads++;
    else if (A?.notLead) notLeadWhy[A.notLead] = (notLeadWhy[A.notLead] || 0) + 1;

    // ---- repeat inquiries: a past customer who comes in again through a channel is a lead for that channel ----
    // (e.g. a past customer who calls from a Meta ad, with the job's lead source set to Facebook). Records within
    // 30 days are one inquiry. An inquiry counts only when one of its records names an acquisition channel, or a
    // Meta form was filled in for it; plain repeat work with no source, or "Past customer", is not a lead.
    {
      const firstWin = existing ? null : addDays(p.created, 30);
      const ev = p.vals.filter((v) => v.d && v.d >= from && (!firstWin || v.d > firstWin)).map((v) => ({ d: v.d, value: v.value, field: v.field }));
      const f = formFor(p); const fd = f ? localDay(f.created_time) : null;
      if (fd && fd >= from && (existing ? true : fd > firstWin)) ev.push({ d: fd, form: f });
      ev.sort((a, b) => (a.d < b.d ? -1 : 1));
      const groups = []; for (const e of ev) { const g = groups[groups.length - 1]; if (g && daysBetween(g.d, e.d) <= 30) g.ev.push(e); else groups.push({ d: e.d, ev: [e] }); }
      for (const g of groups) {
        let ch = null, by = null, raw = null;
        const form = g.ev.find((e) => e.form);
        if (form) { ch = 'Meta'; by = 'meta form'; raw = form.form.form_name || 'Meta lead form'; }
        else for (const e of g.ev) {
          const r = lookupValue(e.value);
          if (!r) { unsortedVals.set(String(e.value).trim().slice(0, 60), (unsortedVals.get(String(e.value).trim().slice(0, 60)) || 0) + 1); continue; }
          if (r.channel && LEAD_CHANNELS.includes(r.channel) && r.channel !== 'Past customer') { ch = r.channel; by = 'source value'; raw = e.value; break; }
        }
        if (!ch) continue;
        repeatN[ch] = (repeatN[ch] || 0) + 1; stepCount[by] = (stepCount[by] || 0) + 1;
        put(leadsDaily[ch], g.d); cell(month(g.d), ch).leads++;
        if (daysBetween(g.d, today) <= 400) leadList.push({ n: p.name, d: g.d, ch, by, raw: String(raw).slice(0, 40), g: null, h: hcpLink('customer', p.id), b: p.jobDays.some((d) => d >= g.d), e: p.estDays.some((d) => d >= g.d), done: p.doneDays.some((d) => d >= g.d), ret: true });
      }
    }

    // ---- revenue ----
    if (!bc || !bc.done.length) continue;
    let src;
    if (existing) {
      src = 'Existing customers'; how[imported ? 'imported' : 'existing']++;
      // came back through a paid source after tracking started: a later HCP lead/job/estimate whose source is paid,
      // or a Meta form filled in after that date
      const later = p.vals.filter((v) => v.d && v.d >= trackStart && PAID.includes(lookupValue(v.value)?.channel));
      const f = formFor(p); const fd = f ? localDay(f.created_time) : null;
      const cands = [...later.map((v) => ({ d: v.d, ch: lookupValue(v.value).channel, raw: v.value })), ...(fd && fd >= trackStart && (!firstDoneDay || fd > firstDoneDay) ? [{ d: fd, ch: 'Meta', raw: f.form_name || 'Meta lead form' }] : [])].sort((a, b) => (a.d < b.d ? -1 : 1));
      const back = cands.find((c) => bc.done.some((d) => d.day >= addDays(c.d, -7)));
      if (back) {
        let before = 0, after = 0, jobsN = 0;
        for (const d of bc.done) { if (d.day >= addDays(back.d, -7)) { put(revBy['Returning via ads'], d.day, d.amt); after += d.amt; jobsN++; } else { put(revBy['Existing customers'], d.day, d.amt); before += d.amt; } }
        put(newBy['Existing customers'], bc.done[0].day);
        const k = ((custCohorts[month(bc.done[0].day)] ||= {})['Existing customers'] ||= { customers: 0, jobs: 0, revenue: 0 });
        k.customers++; k.jobs += bc.done.length - jobsN; k.revenue += before;
        how.returning++;
        credited.push({ n: p.name, src: 'Returning via ads', via: back.ch, raw: String(back.raw).slice(0, 40), lead: back.d, first: bc.done.find((d) => d.day >= addDays(back.d, -7)).day, jobs: jobsN, rev: Math.round(after), h: hcpLink('customer', p.id), g: null });
        continue;
      }
    } else if (A?.notLead) { src = 'Other sources'; viaN.notLead = (viaN.notLead || 0) + 1; }
    else {
      src = A.channel;
      if (src === 'Source not captured' && p.created < trackStart) { src = 'Before tracking'; how.before_tracking++; }
      else if (src === 'Source not captured') how.not_captured++;
      viaN[A.by] = (viaN[A.by] || 0) + 1;
    }
    put(newBy[src], bc.done[0].day);
    const k = ((custCohorts[month(bc.done[0].day)] ||= {})[src] ||= { customers: 0, jobs: 0, revenue: 0 });
    k.customers++;
    let total = 0;
    for (const d of bc.done) { put(revBy[src], d.day, d.amt); k.jobs++; k.revenue += d.amt; total += d.amt; }
    if (src !== 'Existing customers') credited.push({ n: p.name, src, via: A?.by || 'none', raw: A?.value ? String(A.value).slice(0, 40) : null, lead: p.created, first: bc.done[0].day, jobs: bc.done.length, rev: Math.round(total), h: hcpLink('customer', p.id), g: A?.ghl ? gLink(A.ghl.id) : null });
  }
  credited.sort((a, b) => (a.first < b.first ? 1 : -1));
  notes.push(`HCP people: ${people.size} (customers ${(hcp.customers || []).length}, HCP leads ${(hcp.leads || []).length}). New leads counted: ${leadList.length} in the last 400 days. Existing customers with new jobs or estimates since ${start}: ${existingLeads}.${dupes ? ` ${dupes} duplicate customer records (same phone or email within 60 days) counted once.` : ''}`);
  if (Object.keys(repeatN).length) notes.push(`Past customers who came in again through a channel (counted as leads for it, not as new customers): ${Object.entries(repeatN).map(([k, v]) => `${k} ${v}`).join(', ')}.`);
  notes.push(`How lead sources were decided: ${Object.entries(stepCount).map(([k, v]) => `${k} ${v}`).join(', ') || 'none yet'}. ${conflictN} leads had evidence pointing to another channel (the earlier step won).`);
  if (Object.keys(notLeadWhy).length) notes.push(`Not counted as leads: ${Object.entries(notLeadWhy).map(([k, v]) => `${k} ${v}`).join(', ')}.`);
  if (unsortedVals.size) notes.push(`HCP lead sources not yet sorted (add them to source_values in config.json): ${[...unsortedVals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, v]) => `"${k}" ${v}`).join(', ')}.`);
  if ((metaForms || []).length) notes.push(`Meta lead forms on file: ${(metaForms || []).length}; leads credited from a form: ${stepCount['meta form'] || 0}.`);
  if (HIST) notes.push(`GoHighLevel used as history only (contacts up to ${HIST}): ${stepCount['GHL history'] || 0} leads had no HCP source and took their GHL call or form source.`);
  notes.push(`Revenue attribution since ${start}: ${Object.entries(viaN).map(([k, v]) => `${k} ${v}`).join(', ')}; no source ${how.not_captured}; existing customers ${how.existing + how.imported} (${how.imported} from bulk imports), of whom ${how.returning} came back through a paid source.`);

  // ---- what happened to each ad lead (last 90 days), from HCP ----
  const OUT = ['Job done', 'Job booked, not done', 'Estimate only', 'No job or estimate yet'];
  const since = addDays(today, -90);
  const outcome = {}; const outList = [];
  for (const l of leadList) {
    if (!PAID.includes(l.ch) || l.d < since) continue;
    const k = l.done ? OUT[0] : l.b ? OUT[1] : l.e ? OUT[2] : OUT[3];
    (outcome[l.ch] ||= Object.fromEntries(OUT.map((o) => [o, 0])))[k]++;
    outList.push({ n: l.n, ch: l.ch, d: l.d, k, g: l.g, h: l.h });
  }
  const leadOutcomes = { cats: OUT, since, byCh: outcome };

  // ---- checks (Maadi-style): printed PASS/FAIL on every run ----
  const checks = [];
  const check = (name, bad, detail = '') => checks.push({ name, ok: !bad, bad, detail });
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const dupH = new Set([...dupIds].map((id) => hcpLink('customer', id)));
  check('Every lead has exactly one known channel', leadList.filter((l) => !LEAD_CHANNELS.includes(l.ch)).length, `${leadList.length} leads in the last 400 days`);
  check('Every credited customer is in the lead list with the same channel', credited.filter((x) => !['Returning via ads', 'Before tracking', 'Other sources'].includes(x.src) && x.lead >= addDays(today, -400) && !dupH.has(x.h) && !leadList.some((l) => l.h === x.h && l.ch === x.src)).length);
  { const revAll = sum(rev.total), revSrc = SOURCES.reduce((x, s) => x + sum(revBy[s]), 0);
    check('Revenue by source adds up to all completed-job revenue', Math.abs(revAll - revSrc) > 1 ? 1 : 0, `$${Math.round(revSrc).toLocaleString()} of $${Math.round(revAll).toLocaleString()}`);
    const newAll = sum(newCustomers), newSrc = SOURCES.reduce((x, s) => x + sum(newBy[s]), 0);
    check('New customers by source add up to all customers with a completed job', Math.abs(newAll - newSrc), `${newSrc} of ${newAll}`); }
  for (const ch of PAID) {
    const custN = sum(newBy[ch].slice(-365)), leadN = sum(leadsDaily[ch].slice(-400));
    check(`${ch}: new customers ≤ leads`, custN > leadN ? 1 : 0, `${custN} customers in 12 months, ${leadN} leads in 400 days`);
  }

  // ---- calls and replies: not in the Housecall Pro API ----
  const calls = { answered: zeros(), missed: zeros(), voicemail: zeros() };
  const heat = Array.from({ length: 7 }, () => new Array(24).fill(0)), heatAll = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const fix = config.routing_fix_date;
  const ba = { before: { answered: 0, missed: 0, voicemail: 0 }, after: { answered: 0, missed: 0, voicemail: 0 } };
  const missList = [], callMsgs = 0;
  const r = { median: null, n: 0, noReply: 0 };
  const waiting = { total: 0, lt1: 0, d1_3: 0, d3p: 0, older: 0, skipped: 0 }; const waitList = [];
  const loc = ghl?.locationId || '';
  // every HCP lead source value on a customer, lead, job or estimate since the marketing start, and what it counts as
  const rawCount = new Map();
  for (const p of people.values()) for (const v of p.vals) { if (!v.d || v.d < start) continue; const k = String(v.value).trim().slice(0, 40); rawCount.set(k, (rawCount.get(k) || 0) + 1); }
  const match = { hcp: leadList.length }; const diag = {};
  const hcpWith = { phone: 0, email: 0 }; for (const p of people.values()) { if (p.keys.ph.length) hcpWith.phone++; if (p.keys.em) hcpWith.email++; }
  const ghlWith = { phone: 0, email: 0 };

  // ======================= Windsor: spend, listings, rankings =======================
  const ex = rx(config.windsor.exclude_campaigns);
  const spend = { 'Google Ads': zeros(), Meta: zeros() };
  const clicks = { 'Google Ads': zeros(), Meta: zeros() };
  const lastSpend = {};
  const lsaRe = rx(config.windsor.exclude_google_lsa || 'localservices');
  const lsaWin = {}, lsaLeads = {};
  for (const x of win.gads || []) { if (lsaRe.test(x.campaign || '')) { const m = month(x.date); lsaWin[m] = (lsaWin[m] || 0) + num(x.spend); lsaLeads[m] = (lsaLeads[m] || 0) + num(x.conversions); continue; } if (ex.test(x.campaign || '')) continue; put(spend['Google Ads'], x.date, num(x.spend)); put(clicks['Google Ads'], x.date, num(x.clicks)); if (num(x.spend) > 0 && (!lastSpend['Google Ads'] || x.date > lastSpend['Google Ads'])) lastSpend['Google Ads'] = x.date; }
  for (const x of win.meta || []) { if (ex.test(x.campaign || '')) continue; put(spend.Meta, x.date, num(x.spend)); put(clicks.Meta, x.date, num(x.clicks)); if (num(x.spend) > 0 && (!lastSpend.Meta || x.date > lastSpend.Meta)) lastSpend.Meta = x.date; }
  // Leads as each ad platform reports them (Windsor). Many never reach Housecall Pro, so the page shows both.
  const platformLeads = { 'Google Ads': zeros(), Meta: zeros(), LSA: zeros() };
  for (const x of win.gads || []) { const v = num(x.conversions); if (!v) continue; if (lsaRe.test(x.campaign || '')) put(platformLeads.LSA, x.date, v); else if (!ex.test(x.campaign || '')) put(platformLeads['Google Ads'], x.date, v); }
  for (const x of win.meta || []) { if (ex.test(x.campaign || '')) continue; put(platformLeads.Meta, x.date, Math.max(num(x.actions_lead), num(x.actions_onsite_conversion_lead_grouped)) + num(x.actions_click_to_call_call_confirm)); }
  for (const k of Object.keys(platformLeads)) {
    platformLeads[k] = platformLeads[k].map((v) => Math.round(v));
    // no rows at all means the feed lacks the field, not zero leads: fall back to the Housecall Pro count on the page
    if (!platformLeads[k].some(Boolean)) { delete platformLeads[k]; notes.push(`${k}: the ad platform reported no leads in Windsor, so the page shows Housecall Pro leads for it.`); }
  }
  // ---- Billed months and tracked calls ----
  // Google Ads: where the monthly statement is entered, scale that month's daily spend to what Google charged
  // (Windsor reports cost before over-delivery credits).
  const billed = lsaSpend.google_ads || {};
  for (const [m, amt] of Object.entries(billed)) {
    const ix = days.map((d, i) => (month(d) === m ? i : -1)).filter((i) => i >= 0);
    const tot = ix.reduce((a, i) => a + spend['Google Ads'][i], 0);
    if (tot > 0) for (const i of ix) spend['Google Ads'][i] *= amt / tot;
    else if (ix.length) for (const i of ix) spend['Google Ads'][i] = amt / ix.length;
  }
  // GoHighLevel still receives the tracking-line calls and website forms. Counted here, nothing else is taken from it.
  const trackedCalls = [];
  const callLeads = { 'Google Ads': zeros(), LSA: zeros() };
  if (config.ghl?.count_calls && (ghl.contacts || []).length) {
    const CS = Object.fromEntries(Object.entries(config.ghl.call_sources || {}).map(([k, v]) => [k.trim().toLowerCase(), v]));
    const perMin = new Map(); for (const c of ghl.contacts) { const k = String(c.dateAdded || '').slice(0, 16); perMin.set(k, (perMin.get(k) || 0) + 1); }
    const hk = new Set(); for (const p of people.values()) { p.keys.ph.forEach((x) => hk.add(x)); if (p.keys.em) hk.add(p.keys.em); }
    for (const c of ghl.contacts) {
      const d = localDay(c.dateAdded); if (!d || d < start) continue;
      if ((perMin.get(String(c.dateAdded || '').slice(0, 16)) || 0) >= 10) continue; // bulk load, not a lead
      const src = String(c.source || '').trim();
      let ch = CS[src.toLowerCase()], kind = 'Tracked call';
      if (!ch) {
        const a = { ...(c.lastAttributionSource || {}), ...(c.attributionSource || {}) };
        const paid = a.gclid || a.gbraid || a.wbraid || /^paid search$/i.test(a.sessionSource || '') || (/google/i.test(a.utmSource || '') && /cpc|ppc|paid/i.test(a.utmMedium || ''));
        if (paid && (lookupValue(src)?.form || /form/i.test(a.medium || ''))) { ch = 'Google Ads'; kind = 'Website form from a paid search click'; }
      }
      if (!ch) continue;
      put(callLeads[ch], d);
      const ph = phone10(c.phone), em = email(c.email);
      trackedCalls.push({ n: ghlName(c), d, ch, kind, inHcp: !!((ph && hk.has(ph)) || (em && hk.has(em))), g: gLink(c.id) });
    }
  }
  // Leads per paid channel, month by month: the larger of the ad platform's count and the tracked calls and forms.
  // LSA months with charged leads entered from the statement use those (what Google billed).
  const leadBasis = {};
  for (const ch of ['Google Ads', 'LSA']) {
    const plat = platformLeads[ch] || zeros(), calls = callLeads[ch], out = zeros();
    leadBasis[ch] = {};
    for (const m of months) {
      const ix = days.map((d, i) => (month(d) === m ? i : -1)).filter((i) => i >= 0);
      const sum = (a) => ix.reduce((x, i) => x + a[i], 0);
      const P = sum(plat), C = sum(calls);
      let src = C > P ? calls : plat; leadBasis[ch][m] = C > P ? 'tracked calls and forms' : P ? 'ad platform' : null;
      const charged = ch === 'LSA' ? lsaSpend.leads?.[m] : undefined;
      if (charged != null) {
        // place the charged count on the days calls came in, then spread any remainder
        let left = charged; const shape = C >= P ? calls : plat;
        for (const i of ix) { const v = Math.min(shape[i], left); out[i] = v; left -= v; }
        for (let k = 0; left > 0 && ix.length; k++, left--) out[ix[(k * 7) % ix.length]]++;
        leadBasis[ch][m] = 'charged leads (statement)';
      } else for (const i of ix) out[i] = src[i];
    }
    if (out.some(Boolean)) platformLeads[ch] = out;
  }
  const metaCamp = (win.meta || []).reduce((s, x) => s + num(x.spend), 0);
  const metaAll = (win.metaTotal || []).reduce((s, x) => s + num(x.spend), 0);
  if (metaAll && Math.abs(metaAll - metaCamp) / metaAll > 0.05) notes.push(`Meta campaign rows ($${metaCamp.toFixed(0)}) differ from account total ($${metaAll.toFixed(0)}); check campaign coverage.`);
  for (const [ch, d] of Object.entries(lastSpend)) if (config.ads_active && daysBetween(d, today) > 5) notes.push(`${ch}: no spend rows after ${d}. Confirm in the ad platform before reading as paused.`);
  const lsa = lsaSpend.months || {};
  const missingLsa = months.filter((m) => m >= '2026-04' && m < month(today) && !(m in lsa));

  const listings = config.windsor.listings.map((l) => {
    const calls = zeros(), web = zeros(), impr = zeros(), rev = zeros();
    for (const x of win.gbp?.[l.id] || []) { put(calls, x.date, num(x.call_clicks)); put(web, x.date, num(x.website_clicks)); put(impr, x.date, num(x.impressions)); }
    const seen = new Set(); const stars = [];
    for (const x of win.reviews?.[l.id] || []) {
      if (!x.review_id || seen.has(x.review_id)) continue; seen.add(x.review_id);
      put(rev, localDay(x.review_create_time));
      stars.push({ d: localDay(x.review_create_time), s: { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 }[x.review_star_rating] || num(x.review_star_rating) });
    }
    const t = win.totals?.[l.id];
    return { id: l.id, name: l.name, area: l.area, moved: l.moved || null, calls, web, impr, reviews: rev, total: t ? num(t.review_total_count) : seen.size, rating: t ? num(t.review_average_rating_total) : null };
  });

  // rankings: weekly avg position per non-brand query
  const brand = rx(config.windsor.brand_queries);
  const rankEx = rx(config.windsor.rank_exclude || '$^');
  const weekOf = (d) => Math.floor(daysBetween(d, today) / 7); // 0 = this week
  const rankFor = (rows) => {
  const q = new Map();
  for (const x of rows || []) {
    if (!x.query || brand.test(x.query) || rankEx.test(x.query)) continue;
    const w = weekOf(x.date); if (w < 0 || w > 11) continue;
    const o = q.get(x.query) || { query: x.query, impr: 0, clicks: 0, wk: Array.from({ length: 12 }, () => ({ p: 0, i: 0 })) };
    const i = num(x.impressions); o.impr += i; o.clicks += num(x.clicks);
    o.wk[11 - w].p += num(x.position) * Math.max(i, 1); o.wk[11 - w].i += Math.max(i, 1);
    q.set(x.query, o);
  }
  return [...q.values()].sort((a, b) => b.impr - a.impr).slice(0, 25).map((o) => {
    const series = o.wk.map((w) => (w.i ? +(w.p / w.i).toFixed(1) : null));
    const avg = (arr) => { const v = arr.filter((x) => x != null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
    const now = avg(series.slice(8)), before = avg(series.slice(4, 8));
    return { query: o.query, pos: now != null ? +now.toFixed(1) : null, change: now != null && before != null ? +(before - now).toFixed(1) : null, impr: o.impr, clicks: o.clicks, series };
  }).filter((x) => x.pos != null);
  };
  const rankings = rankFor(win.sc);


  // ======================= website (Search Console, per site) =======================
  const townRe = rx(config.windsor.towns || '$^'), topics = (config.windsor.topics || []).map(([n, m]) => [n, rx(m)]);
  const sites = (config.windsor.sites || []).map((st) => {
    const src = win.sites?.[st.id];
    if (!src) return { name: st.name, pending: !!st.pending };
    const clicks = zeros(), impr = zeros(), posW = zeros();
    for (const x of src.totals || []) { put(clicks, x.date, num(x.clicks)); put(impr, x.date, num(x.impressions)); put(posW, x.date, num(x.position) * num(x.impressions)); }
    // last 28 days vs the 28 before, by topic and by town (non-brand, service-area queries only)
    const cut1 = addDays(today, -28), cut0 = addDays(today, -56);
    const agg = () => ({ i: 0, c: 0, pw: 0, pi: 0, ppw: 0, ppi: 0 });
    const byTopic = {}, byTown = {}, qAgg = new Map(); let brandC = 0, brandI = 0, nbC = 0, nbI = 0;
    for (const x of src.queries || []) {
      const q = String(x.query || '').toLowerCase(); if (!q || !x.date || x.date < cut0) continue;
      if (rankEx.test(q)) continue;
      const i = num(x.impressions), c = num(x.clicks), p = num(x.position), cur = x.date >= cut1;
      if (brand.test(q)) { if (cur) { brandC += c; brandI += i; } continue; }
      if (cur) { nbC += c; nbI += i; }
      const add = (o) => { if (cur) { o.i += i; o.c += c; o.pw += p * i; o.pi += i; } else { o.ppw += p * i; o.ppi += i; } };
      const tp = (topics.find(([, re]) => re.test(q)) || ['Other'])[0]; add(byTopic[tp] ||= agg());
      const tm = q.match(townRe); if (tm) add(byTown[tm[0].replace(/\b\w/g, (m) => m.toUpperCase())] ||= agg());
      if (cur) { const o = qAgg.get(q) || { q, i: 0, c: 0, pw: 0 }; o.i += i; o.c += c; o.pw += p * i; qAgg.set(q, o); }
    }
    const fin = (o) => ({ impr: o.i, clicks: o.c, pos: o.pi ? +(o.pw / o.pi).toFixed(1) : null, prev: o.ppi ? +(o.ppw / o.ppi).toFixed(1) : null });
    const striking = [...qAgg.values()].map((o) => ({ q: o.q, impr: o.i, clicks: o.c, pos: o.i ? +(o.pw / o.i).toFixed(1) : null })).filter((o) => o.pos >= 8 && o.pos <= 20 && o.impr >= 5).sort((a, b) => b.impr - a.impr).slice(0, 15);
    const pages = (src.pages || []).map((x) => ({ u: String(x.page || '').replace(/^https?:\/\/[^/]+/, '') || '/', clicks: num(x.clicks), impr: num(x.impressions), pos: +num(x.position).toFixed(1) })).filter((x) => !rankEx.test(x.u)).sort((a, b) => b.clicks - a.clicks || b.impr - a.impr).slice(0, 15);
    const rr = (a) => a.map((v) => Math.round(v));
    return { name: st.name, clicks: rr(clicks), impr: rr(impr), posW: rr(posW),
      topics: Object.entries(byTopic).map(([n, o]) => ({ n, ...fin(o) })).sort((a, b) => b.impr - a.impr),
      towns: Object.entries(byTown).map(([n, o]) => ({ n, ...fin(o) })).sort((a, b) => b.impr - a.impr).slice(0, 15),
      brand: { clicks: brandC, impr: brandI }, nonBrand: { clicks: nbC, impr: nbI }, striking, pages,
      rankings: rankFor(src.queries), dataFrom: (src.totals || []).filter((x) => num(x.impressions) > 0).map((x) => x.date).sort()[0] || null };
  });

  // ======================= insights =======================
  // technicians: credit the first assigned employee on each completed job
  const techName = (j) => { const e = (j.assigned_employees || j.employees || [])[0]; return e ? [e.first_name, e.last_name].filter(Boolean).join(' ') || e.name || 'Unassigned' : 'Unassigned'; };
  const techs = {};
  for (const c of byCust.values()) for (const d of c.done) {
    const n = techName(d.j); const o = techs[n] ||= { rev: zeros(), cnt: zeros(), repl: zeros() };
    put(o.rev, d.day, d.amt); put(o.cnt, d.day); if (d.type === 'Replacement') put(o.repl, d.day);
  }
  for (const o of Object.values(techs)) o.rev = o.rev.map(Math.round);
  // estimates: sent date, won, value, days until a job was booked for that customer
  const estStats = [];
  for (const e of hcp.estimates || []) {
    const d = localDay(e.created_at); if (!d || d < from) continue;
    const opts = e.options || [];
    const won = opts.some((o) => /approved/.test(String(o.approval_status || o.status || '').toLowerCase()));
    const lost = !won && opts.length && opts.every((o) => /declin|expired/.test(String(o.approval_status || o.status || '').toLowerCase()));
    const cid = e.customer?.id || e.customer_id; const cust = cid && byCust.get(cid);
    const booked = cust ? cust.created.find((x) => x >= d) : null;
    const wonOpt = opts.find((o) => /approved/.test(String(o.approval_status || '').toLowerCase()));
    estStats.push([d, won ? 1 : lost ? -1 : 0, Math.round(amount((wonOpt || opts[0] || {}).total_amount)), booked && won ? daysBetween(d, booked) : null]);
  }
  // tune-ups due: last tune-up 10 to 14 months ago and none since
  const tuneDue = [];
  for (const c of byCust.values()) {
    const tu = c.done.filter((d) => d.type === 'Tune-up'); if (!tu.length) continue;
    const last = tu[tu.length - 1].day, age = daysBetween(last, today);
    if (age >= 300 && age <= 430) tuneDue.push({ n: c.name, last, jobs: c.done.length, ltv: Math.round(c.done.reduce((x, d) => x + d.amt, 0)), h: hcpLink('customer', c.id) });
  }
  tuneDue.sort((a, b) => (a.last < b.last ? -1 : 1));
  // campaigns: a GHL pipeline, matched to HCP jobs booked after each opportunity was created
  const stageName = new Map(); const pipeName = new Map();
  const phoneIdx = new Map(), emailIdx = new Map();
  for (const c of byCust.values()) { for (const p of c.keys.ph) phoneIdx.set(p, c.id); if (c.keys.em) emailIdx.set(c.keys.em, c.id); }
  for (const pl of ghl.pipelines || []) { pipeName.set(pl.id, pl.name); for (const st of pl.stages || []) stageName.set(st.id, st.name); }
  const contactById = new Map((ghl.contacts || []).map((c) => [c.id, c]));
  const campaigns = (config.campaigns || []).map((cp) => {
    const re = rx(cp.pipeline), win = cp.window_days || 21, foWin = cp.follow_on_days || 30, offer = rx(cp.offer || 'tune');
    const opps = (ghl.opportunities || []).filter((o) => re.test(pipeName.get(o.pipelineId) || o.pipeline?.name || ''));
    const stages = {}; const list = []; let booked = 0, done = 0, revenue = 0, followOn = 0, otherWork = 0; const starts = [];
    for (const o of opps) {
      const d = localDay(o.createdAt || o.dateAdded); if (!d) continue; starts.push(d);
      const st = stageName.get(o.pipelineStageId) || o.status || 'Open'; stages[st] = (stages[st] || 0) + 1;
      const ct = contactById.get(o.contactId) || o.contact || {};
      const cid = phoneIdx.get(phone10(ct.phone)) || emailIdx.get(email(ct.email));
      const cust = cid && byCust.get(cid);
      const inWin = (x) => x >= d && daysBetween(d, x) <= win;
      // the campaign's own result: a tune-up booked or done after the customer was texted
      const tuJobs = cust ? cust.jobs.filter((j) => inWin(localDay(j.created_at) || '') && jobType(j) === 'Tune-up') : [];
      // booked within the window after the text; the visit itself can happen later
      const tuDone = cust ? cust.done.filter((x) => x.type === 'Tune-up' && inWin(localDay(x.j.created_at) || x.day)) : [];
      const firstTu = tuDone[0]?.day || null;
      // follow-on: repair or replacement completed after that campaign tune-up
      const fo = firstTu ? cust.done.filter((x) => (x.type === 'Repair' || x.type === 'Replacement') && x.day >= firstTu && daysBetween(firstTu, x.day) <= foWin) : [];
      // other work in the window that did not come through a campaign tune-up (not credited)
      const other = cust && !firstTu ? cust.done.filter((x) => inWin(x.day) && x.type !== 'Tune-up').reduce((a, x) => a + x.amt, 0) : 0;
      const rv = tuDone.reduce((a, x) => a + x.amt, 0), fov = fo.reduce((a, x) => a + x.amt, 0);
      if (tuJobs.length || tuDone.length) booked++; if (tuDone.length) done++; revenue += rv; followOn += fov; otherWork += other;
      list.push({ n: ghlName(ct) !== 'Contact' ? ghlName(ct) : (o.name || 'Contact'), d, st, b: !!(tuJobs.length || tuDone.length), rv: Math.round(rv + fov), g: gLink(o.contactId), h: cust ? hcpLink('customer', cust.id) : null });
    }
    list.sort((a, b) => b.rv - a.rv || (b.b - a.b) || (a.d < b.d ? 1 : -1));
    return { name: cp.name, start: starts.sort()[0] || null, opps: list.length, stages: Object.entries(stages).sort((a, b) => b[1] - a[1]), booked, done, revenue: Math.round(revenue), followOn: Math.round(followOn), otherWork: Math.round(otherWork), window: win, foWindow: foWin, list: list.slice(0, 1200) };
  });
  if ((config.campaigns || []).length && !campaigns.some((c) => c.opps)) notes.push(`Campaigns: no GHL pipeline matched "${config.campaigns.map((c) => c.pipeline).join(', ')}". Pipelines found: ${[...pipeName.values()].join(', ') || 'none'}.`);

  const r0 = (a) => a.map((v) => Math.round(v));
  for (const k of Object.keys(rev)) rev[k] = r0(rev[k]);
  for (const k of Object.keys(spend)) spend[k] = spend[k].map((v) => +v.toFixed(2));
  for (const m of Object.values(custCohorts)) for (const c of Object.values(m)) c.revenue = Math.round(c.revenue);
  for (const k of Object.keys(revBy)) revBy[k] = r0(revBy[k]);
  if (r.median != null) r.median = +r.median.toFixed(1);
  if (r.within5 != null) r.within5 = +r.within5.toFixed(3);
  return {
    meta: { name: config.name, generated: new Date().toISOString(), today, tz, from, adsActive: config.ads_active, routingFix: fix, messageWindow: config.ghl.message_window_days, gbpLag: config.windsor.gbp_lag_days, notes, missingLsa, lastSpend },
    days, types: TYPES, channels: LEAD_CHANNELS, paid: PAID,
    daily: { rev, cnt, newCustomers, leads: leadsDaily, platformLeads, calls, spend, clicks, revBy, newBy },
    metaFormReach: { forms: metaFormReach.forms, reached: metaFormReach.reached },
    sources: SOURCES, marketingStart: start, trackingStart: trackStart, matching: match, checks,
    audit: { rawSources: [...rawCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([k, v]) => { const r = lookupValue(k); return [k, v, r?.channel || (r?.form ? 'Website' : r?.skip ? 'ignored' : 'Not yet sorted')]; }), callMessages: callMsgs, messages: (ghl.messages || []).length, conversations: (ghl.conversations || []).length, contacts: (ghl.contacts || []).length, opportunities: (ghl.opportunities || []).length, waitingSkipped: waiting.skipped },
    lsa, lsaWindsor: Object.fromEntries(Object.entries(lsaWin).map(([m, v]) => [m, +v.toFixed(2)])), lsaCharged: { ...lsaLeads, ...(lsaSpend.leads || {}) }, leadBasis, cohorts, custCohorts, attribution: how, listings, rankings,
    snapshot: {
      waiting, link: loc ? `${config.ghl.app_base}/v2/location/${loc}/conversations/conversations` : null,
      estimates: { open: estOpen, value: Math.round(estValue), aged: estAged }, needsScheduling: unsched.length, schedule,
      customers: { withJob, repeat, winback12: wb12, winback24: wb24 },
      pullThrough: { tuneups: tune, converted: tuneConv, revenue: Math.round(tuneConvRev) },
      response: r, heat, heatAll, beforeAfter: ba, existingInCrm: existingLeads, syncExcluded: 0,
    },
    techs, estStats, campaigns, sites, leadOutcomes, leadHeat, answering: config.answering_hours || [8, 20],
    lists: {
      metaForms: metaFormReach.list.slice(0, 1500), trackedCalls: trackedCalls.sort((a, b) => (a.d < b.d ? 1 : -1)).slice(0, 1500), credited: credited.slice(0, 2500), leads: leadList.sort((a, b) => (a.d < b.d ? 1 : -1)).slice(0, 3000), waiting: waitList.slice(0, 300),
      estimates: estList.slice(0, 300), unscheduled: unsched.slice(0, 300), missed: missList.sort((a, b) => (a.t < b.t ? 1 : -1)).slice(0, 400),
      winback: winList.sort((a, b) => b.ltv - a.ltv).slice(0, 300), tuneDue: tuneDue.slice(0, 600), outcomes: outList.sort((a, b) => (a.d < b.d ? 1 : -1)).slice(0, 1500),
    },
  };
}
