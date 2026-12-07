# hvac-dashboard

Business dashboard for Quality HVAC by Fibid. No health data, so the GitHub Action reads the systems directly (no droplet). The page is a static Netlify site; the data file is AES-256-GCM encrypted (PBKDF2-SHA256, 200k iterations, gzip first) and unlocked in the browser with the dashboard password.

## Secrets (GitHub → Settings → Secrets and variables → Actions)
| Name | What it is |
|---|---|
| `HCP_API_KEY` | Housecall Pro API key (MAX plan, generated from an admin login) |
| `GHL_TOKEN` | GHL Private Integration token (`pit-…`), view-only scopes: contacts, conversations, conversations/message, opportunities, locations |
| `GHL_LOCATION_ID` | The ID after `/location/` in the GHL sub-account URL |
| `WINDSOR_API_KEY` | Windsor.ai API key |
| `DASHBOARD_KEY` | The dashboard password |
| `NETLIFY_AUTH_TOKEN`, `NETLIFY_SITE_ID` | Netlify deploy token and the `hvac-dashboard` site ID |

The first step of every run (`scripts/check.mjs`) prints OK or FAIL for each connection. 401 = key invalid, 403 = valid key missing permission/plan, 404 = wrong ID.

## How each number is computed
- **Revenue / jobs / average job**: Housecall Pro jobs with a completed status, dated by completion, `total_amount` (cents). Cancelled jobs excluded. Lessen property-management work is not in the pilot.
- **Job type**: regex on job type, description, tags and line items (`config.json → job_types`).
- **New customer**: the customer's first completed HCP job.
- **Lead source** (`scripts/attribution.mjs`, same rules as the Maadi dashboard): one answer per contact, first step that applies wins: 1) Meta lead form matched by phone or email (Windsor `facebook_leads`, Page 181579595350082) → 2) a tracking number in `config.json → tracking_numbers` → 3) a source value listed in `config.json → source_values` → 4) an ad click in GHL attribution (gclid, fbclid, cpc) → 5) a website visit → 6) only a website form name (`form_sources`). Nothing is guessed: a value not in `source_values` shows as **Not yet sorted** (listed in the run summary) until it's added. GHL's own values ("form", "call", "manual") are ignored, so a form fill from an ad click is credited to the ad. Tags never decide a source unless the tag itself is a listed value; the tune-up campaign tag on nearly every contact counts for nothing.
- **Lead**: one per person (contacts sharing a phone or email within 60 days are one lead). Not leads: HCP/Lessen sync records, imported lists, text-campaign replies, test records, and source-less contacts tagged as list or sync records (`list_tags`). Existing HCP customers who land in GHL are counted separately.
- **Attribution to revenue**: a new HCP customer is credited to a GHL lead with the **same phone or email** created up to 365 days before their first job (or 7 days after, for data entry). A lead with a real source wins over one without; then the earliest. **A name match is never credited.** No match → the HCP lead source, looked up in the same value list. First job before GHL tracking started (`flow_channels.start`, May 13, 2026) with no match → **Before tracking**. Otherwise **Source not captured**.
- **Existing / returning**: customers whose first job predates `marketing_start` are Existing customers. If one came back through a paid lead after tracking started, the jobs from that lead on are **Returning via ads**: shown, never counted in a channel's ROAS or cost per customer.
- **Checks**: every run prints PASS/FAIL (one channel per lead, credit only within the window, no lead credited twice, no name-only credit, revenue and customers by source add up to the totals, credited customers ≤ leads per paid channel). They're on the run's Summary page with the revenue-by-channel table.
- **Meta form history**: Meta keeps ~90 days, so each run saves form rows to `data/meta-forms.json` with phone and email as salted hashes, and the workflow commits it back. Don't upload the `data` folder when updating.
- **Calls**: inbound GHL call messages (Google Ads, Meta, LSA tracking lines), last 90 days. Voicemail and no-answer/busy/failed are the missed floor; "completed" is not proof of a conversation. Grasshopper main-line calls are not in GHL.
- **First reply**: first outbound message not sent by a workflow/campaign, or an answered inbound call, after the lead's first inbound touch.
- **Waiting**: conversations whose last message is inbound, within 30 days.
- **Spend**: Windsor Google Ads and Meta, excluding other clients' and hiring campaigns (`exclude_campaigns`). Meta campaign rows are checked against an account-wide pull. LSA spend is entered monthly in `data/lsa-spend.json` from LSA billing's "Home Services Ads activity" line.
- **Listings**: each of the three GBP locations pulled separately. Review totals from the review table, not summary fields. Last 3 days are Windsor lag.
- **Rankings**: Search Console, non-brand queries, impression-weighted average position by week. Website results, not the map pack.

## Preview locally
`FIXTURE=1 NO_ENCRYPT=1 node scripts/build.mjs` then serve `public/`. Fake data only; `public/data.json` must never be committed.

## Updating
Upload everything except the `data` folder unless you're entering LSA spend.
