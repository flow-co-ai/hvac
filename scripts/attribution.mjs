// Where did this lead come from? One answer per lead, decided in a fixed order. The first step that applies wins.
// Ported from the Maadi Law dashboard (scripts/lib/attribution.mjs) and adapted to HVAC.
//
//   1. Meta form        The person submitted a Meta lead form (matched by phone or email) no later than 2 days after
//                       the contact was created in GHL. Hard evidence: it names the campaign, ad and form.
//   2. Tracking number  A source value mentions a phone number listed in config.tracking_numbers.
//   3. Source value     What GHL or staff recorded (contact source, opportunity source, listed tags), looked up in
//                       config.source_values (exact match, case and punctuation ignored). A value nobody has listed
//                       becomes "Not yet sorted" with the value shown, until it is added to config.source_values.
//   4. Ad click         GHL's first-touch (then last-touch) attribution shows a Google Ads click (gclid, cpc) or a
//                       Meta click (fbclid, facebook/instagram source).
//   5. Website visit    GHL's attribution shows Google Business Profile, organic search or another site.
//   6. Website form     The only evidence is the name of a website form (config.form_sources). It says the person
//                       used a form, not where they came from, so it ranks below an ad click.
//   Otherwise           Source not captured.
//
// Nothing is guessed. A bulk tag (like the tune-up campaign tag on nearly every contact) never decides a source:
// a tag only counts when the tag itself is a listed value. Each lead keeps the evidence found and what disagreed.

import { config } from './lib.mjs';

export const norm = (v) => String(v ?? '').toLowerCase().replace(/[“”"'`]/g, '').replace(/[\s_]+/g, ' ').replace(/^[\s\-:|,.]+|[\s\-:|,.]+$/g, '').trim();
const phone10 = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };

// GHL fills its own fields with how a record was created. These say nothing about where the person came from.
const SYSTEM_VALUES = /^(form|forms?|survey|calendar|booking|appointment|manual|manually created|csv ?import|import|api|integration|zapier|workflow|crm( ui)?|mobile app|opportunity|contact|lead|call|phone|phone call|inbound|inbound call|outbound|sms|text|email|chat|conversation|n\/a|na|none|null|unknown|other|direct|direct traffic|-)$/;

// Channel ids are the names shown on the page.
export const CHANNELS = {
  LSA: { paid: true },
  'Google Ads': { paid: true },
  Meta: { paid: true },
  'Google listings': {},
  'Google, not specified': {},
  Website: {},
  Referral: {},
  'Past customer': {},
  'Home warranty': {},
  'Property management': {},
  'Other sources': {},
  'Not yet sorted': {},
  'Source not captured': {},
};
// Values in source_values that mean "this record is not a new lead".
export const NOT_LEAD = { exclude: 'test record', 'HCP sync': 'HCP or Lessen sync', 'Imported list': 'imported list', 'Text campaign': 'text campaign reply' };

const table = Object.fromEntries(Object.entries(config.source_values || {}).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [norm(k), v]));
const formNames = new Set((config.form_sources || []).map(norm));
const syncRe = config.sync_pattern ? new RegExp(config.sync_pattern, 'i') : null;
const importRe = config.import_pattern ? new RegExp(config.import_pattern, 'i') : null;
const listTags = new Set((config.list_tags || []).map(norm));
const tracking = Object.entries(config.tracking_numbers || {}).filter(([k]) => !k.startsWith('_')).map(([n, ch]) => [phone10(n), ch]).filter(([n]) => n.length === 10);

// Answer for one value: { channel } | { form: true } | { skip: true } | null (not listed yet)
export function lookupValue(raw) {
  const v = norm(raw);
  if (!v || SYSTEM_VALUES.test(v)) return { skip: true };
  if (formNames.has(v)) return { form: true };
  if (v in table) return table[v] ? { channel: table[v] } : null;
  return null;
}
// A tag counts only when it is a listed value that names a channel or a not-a-lead marker.
export const tagCounts = (t) => { const r = lookupValue(t); return !!(r && r.channel && !NOT_LEAD[r.channel]); };

function fromAttribution(a = {}) {
  const src = norm(a.utmSource || a.sessionSource || ''), med = norm(a.utmMedium || a.medium || ''), url = norm(a.url || a.referrer || '');
  if (a.gclid || a.gbraid || a.wbraid || (/google/.test(src) && /cpc|ppc|paid|ads?/.test(med)) || /^paid search$/.test(src)) return { step: 'ad click', channel: 'Google Ads', value: a.gclid ? 'Google Ads click (gclid)' : `${src}${med ? ` / ${med}` : ''}` };
  if (a.fbclid || /facebook|instagram|^fb$|^ig$|^meta$/.test(src) || /facebook|instagram/.test(med)) return { step: 'ad click', channel: 'Meta', value: a.fbclid ? 'Meta click (fbclid)' : src || med };
  if (/business\.google|google business|gmb|gbp|maps/.test(`${src} ${med} ${url}`)) return { step: 'website visit', channel: 'Google listings', value: src || url };
  if (/google|bing|yahoo|duckduckgo|organic|chatgpt|perplexity/.test(`${src} ${med}`)) return { step: 'website visit', channel: 'Website', value: `${src}${med ? ` / ${med}` : ''}` };
  if (/qualityhvac365|fibid/.test(url)) return { step: 'website visit', channel: 'Website', value: url.slice(0, 40) };
  return null;
}

const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

// lead: { created: 'YYYY-MM-DD', form: { day, campaign, ad, form } | null, values: [{ field, value }] in priority order,
//         attribution, lastAttribution, tags: [] }
// returns { channel, by, value, evidence, conflicts, unsorted } or { notLead: reason }
export function attribute(lead) {
  const evidence = [];
  let unsorted = null;
  // records that are not leads are decided first, from the values themselves (never from bulk tags)
  for (const { value } of lead.values) {
    const r = lookupValue(value);
    if (r && r.channel && NOT_LEAD[r.channel]) return { notLead: NOT_LEAD[r.channel], channel: r.channel };
  }
  // how the record was created (source fields and GHL's medium, never tags): the HCP/Lessen sync or a list import
  // Only when no value names a channel: a Zapier-created call contact with a real source must never read as a sync record.
  const named = lead.values.some((v) => lookupValue(v.value)?.channel);
  const how = named ? [] : [...lead.values.map((v) => v.value), lead.attribution?.medium, lead.attribution?.utmSource, lead.attribution?.sessionSource].filter(Boolean).map(String);
  if (!lead.form && importRe && how.some((v) => importRe.test(v))) return { notLead: 'imported list', channel: 'Imported list' };
  if (!lead.form && syncRe && how.some((v) => syncRe.test(v))) return { notLead: 'HCP or Lessen sync', channel: 'HCP sync' };
  // 1. Meta form
  if (lead.form) {
    const inTime = !lead.created || !lead.form.day || lead.form.day <= addDays(lead.created, 2);
    evidence.push({ step: 'meta form', channel: 'Meta', value: lead.form.form || 'Meta lead form', counts: inTime, note: inTime ? '' : 'form filled in after the contact already existed' });
  }
  // 2. Tracking number
  for (const { value } of lead.values) {
    const digits = String(value).replace(/\D/g, '');
    const hit = tracking.find(([n]) => digits.includes(n));
    if (hit) { evidence.push({ step: 'tracking number', channel: hit[1], value, counts: true }); break; }
  }
  // 3. Source values, in field priority order
  let form = null;
  for (const { field, value } of lead.values) {
    const r = lookupValue(value);
    if (!r) { if (!unsorted) unsorted = { field, value: String(value).trim().slice(0, 60) }; continue; }
    if (r.skip) continue;
    if (r.form) { if (!form) form = { step: 'website form', channel: 'Website', value: String(value).trim(), field, counts: true }; continue; }
    evidence.push({ step: 'source value', channel: r.channel, value: String(value).trim(), field, counts: true });
  }
  // 4–5. Ad click / website visit (first touch, then last touch)
  const a = fromAttribution(lead.attribution) || fromAttribution(lead.lastAttribution);
  if (a) evidence.push({ ...a, counts: true });
  // 6. Website form name
  if (form) evidence.push(form);

  const order = ['meta form', 'tracking number', 'source value', 'ad click', 'website visit', 'website form'];
  const win = order.map((s) => evidence.find((e) => e.step === s && e.counts)).find(Boolean);
  if (win) {
    const conflicts = evidence.filter((e) => e !== win && e.counts && e.channel !== win.channel);
    return { channel: win.channel, by: win.step, value: win.value, evidence, conflicts, unsorted };
  }
  // No evidence at all, and tagged as a list or sync record (imported past customers, HCP sync): not a lead.
  // Tags never give a channel; they only mark a source-less record as a list entry.
  if (!unsorted && (lead.tags || []).some((t) => listTags.has(norm(t)))) return { notLead: 'list or sync record with no source', channel: 'Imported list' };
  if (unsorted) return { channel: 'Not yet sorted', by: 'source value', value: unsorted.value, evidence, conflicts: [], unsorted };
  return { channel: 'Source not captured', by: 'none', value: '', evidence, conflicts: [], unsorted: null };
}
