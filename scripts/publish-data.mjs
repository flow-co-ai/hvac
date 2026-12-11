// Puts the freshly built, encrypted data into Netlify Blobs, where netlify/functions/data.mjs serves it.
// No deploy is needed for new data, so a refresh costs no deploy credits.
// It also works out whether the page itself (index.html, logo, functions) changed since the last deploy,
// and tells the workflow to deploy only then.
//   node scripts/publish-data.mjs                  upload data, print deploy=true|false for the workflow
//   node scripts/publish-data.mjs --mark-deployed  remember the page version that was just deployed
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

const siteID = process.env.NETLIFY_SITE_ID;
const token = process.env.NETLIFY_AUTH_TOKEN;
if (!siteID || !token) {
  console.error("NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN must be set.");
  process.exit(1);
}
const store = getStore({ name: "dashboard", siteID, token });

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.posix.join(dir, e.name);
  return e.isDirectory() ? walk(p) : [p];
});
function pageVersion() {
  const list = [
    ...walk("public").filter((f) => !/^public\/data(\.enc)?\.json$/.test(f)),
    ...(fs.existsSync("netlify/functions") ? walk("netlify/functions") : []),
    "package.json",
  ].sort();
  const h = crypto.createHash("sha256");
  for (const f of list) { h.update(f + "\0"); h.update(fs.readFileSync(f)); }
  return h.digest("hex");
}

const version = pageVersion();

if (process.argv.includes("--mark-deployed")) {
  await store.set("page-version", version);
  console.log(`Saved page version ${version.slice(0, 12)}.`);
  process.exit(0);
}

const data = fs.readFileSync("public/data.enc.json", "utf8");
const parsed = JSON.parse(data);
if (!parsed.ct) throw new Error("public/data.enc.json is not an encrypted data file; not publishing it.");
await store.set("data.enc.json", data);
console.log(`Published data.enc.json (${Math.round(data.length / 1024)} KB) to Netlify Blobs. No deploy needed for data.`);

const deployed = await store.get("page-version");
const needDeploy = deployed !== version;
console.log(needDeploy ? "The page changed (or this is the first run), so it will be deployed." : "The page hasn't changed, so there's no deploy.");
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `deploy=${needDeploy}\n`);
