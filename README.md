# hvac-dashboard

Business dashboard for Quality HVAC by Fibid. No health data, so the GitHub Action reads the systems directly (no droplet). The page is a static Netlify site; the data file is AES-256-GCM encrypted (PBKDF2-SHA256, 200k iterations, gzip first) and unlocked in the browser with the dashboard password.

## Secrets (GitHub → Settings → Secrets and variables → Actions)
| Name | What it is |
|---|---|
| `HCP_API_KEY` | Housecall Pro API key (MAX plan, generated from an admin login) |
| `GHL_TOKEN` | Optional, history only. GHL Private Integration token (`pit-…`), view-only scopes: contacts, opportunities, locations. Remove it (or `ghl.history_until` in config) to stop reading GHL |
| `GHL_LOCATION_ID` | Optional, history only. The ID after `/location/` in the GHL sub-account URL |
| `WINDSOR_API_KEY` | Windsor.ai API key |
| `DASHBOARD_KEY` | The dashboard password |
| `NETLIFY_AUTH_TOKEN`, `NETLIFY_SITE_ID` | Netlify deploy token and the `hvac-dashboard` site ID |

The first step of every run (`scripts/check.mjs`) prints OK or FAIL for each connection. 401 = key invalid, 403 = valid key missing permission/plan, 404 = wrong ID.

## Work done tab
Built the same way as the Al Manakeesh dashboard. Each run reads the team's Monday updates on the Quality HVAC items (`config.json → monday`) and the WhatsApp exports in the shared Drive folder (`config.json → drive`), and Claude writes new, client-safe one-line entries into `data/worklog.json`, which the bot commits back. Entries are never rewritten. To hide one, set `"hide": true` on it; to fix wording, edit its `text`. Secrets: `MONDAY_API_TOKEN`, `GOOGLE_SERVICE_ACCOUNT_JSON` (Viewer on the Drive folder), `ANTHROPIC_API_KEY`.

## How each number is computed
- **Revenue / jobs / average job**: Housecall Pro jobs with a completed status, dated by completion, `total_amount` (cents). Cancelled jobs excluded. Lessen property-management work is not in the pilot.
- **Job type**: regex on job type, description, tags and line items (`config.json → job_types`).
- **New customer**: the customer's first completed HCP job.
- **Housecall Pro is the source of truth** for leads, customers, jobs and revenue. GoHighLevel is no longer a live source: only its contacts up to `ghl.history_until` are read, to give older customers the call or form source GHL recorded when HCP holds none, plus the fall texting-campaign panel. Calls and reply times are not shown: the HCP API does not expose call records.
- **Lead source** (`scripts/attribution.mjs`, same rules as the Maadi dashboard), first step that applies wins: 1) a Meta lead form matched by phone or email (Windsor `facebook_leads`, Page 181579595350082), filled in no later than 2 days after the customer was created → 2) the HCP lead source on the HCP lead, the customer, the first job or the first estimate (earliest record first), looked up in `config.json → source_values` → 3) only when HCP has none and the customer predates `ghl.history_until`: the GHL contact with the same phone or email. Nothing is guessed: a value not in `source_values` shows as **Not yet sorted** (listed in the run summary) until it is added.
- **Lead**: one per new person in HCP, dated when their first HCP record was created (customer, lead, job or estimate). Duplicate customer records sharing a phone or email within 60 days count once. Not leads: customers loaded in a bulk import (a day with `hcp_import_threshold`+ new customers), existing customers (first completed job before `marketing_start`), and sources mapped to HCP sync, Imported list, Text campaign or exclude.
- **Attribution to revenue**: a new customer's completed jobs are credited to their lead's channel, so leads and customers come from the same list and a channel can never show more customers than leads. No source and first record before `flow_channels.start` → **Before tracking**; otherwise **Source not captured**. Booked = an HCP job created on or after the lead day; became a customer = a completed job.
- **Existing / returning**: customers whose first job predates `marketing_start` are Existing customers. If one came back through a paid lead after tracking started, the jobs from that lead on are **Returning via ads**: shown, never counted in a channel's ROAS or cost per customer.
- **Checks**: every run prints PASS/FAIL (one channel per lead, credit only within the window, no lead credited twice, no name-only credit, revenue and customers by source add up to the totals, credited customers ≤ leads per paid channel). They're on the run's Summary page with the revenue-by-channel table.
- **Meta form history**: Meta keeps ~90 days, so each run saves form rows to `data/meta-forms.json` with phone and email as salted hashes, and the workflow commits it back. Don't upload the `data` folder when updating.
- **First reply**: first outbound message not sent by a workflow/campaign, or an answered inbound call, after the lead's first inbound touch.
- **Waiting**: conversations whose last message is inbound, within 30 days.
- **Spend**: Windsor Google Ads and Meta, excluding other clients' and hiring campaigns (`exclude_campaigns`). Meta campaign rows are checked against an account-wide pull. LSA spend is entered monthly in `data/lsa-spend.json` from LSA billing's "Home Services Ads activity" line.
- **Listings**: each of the three GBP locations pulled separately. Review totals from the review table, not summary fields. Last 3 days are Windsor lag.
- **Rankings**: Search Console, non-brand queries, impression-weighted average position by week. Website results, not the map pack.

## Preview locally
`FIXTURE=1 NO_ENCRYPT=1 node scripts/build.mjs` then serve `public/`. Fake data only; `public/data.json` must never be committed.

## Updating
Upload everything except the `data` folder unless you're entering LSA spend.
