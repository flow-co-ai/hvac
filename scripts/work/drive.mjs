// Google Drive: reads the WhatsApp chat exports with a service account that has Viewer on the folder.
import crypto from "node:crypto";
const b64u = (b) => Buffer.from(b).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

async function token() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON; if (!raw) return null;
  let sa; try { sa = JSON.parse(raw); } catch { throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not the full JSON key file"); }
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/drive.readonly", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3000 }));
  const sig = b64u(crypto.createSign("RSA-SHA256").update(head + "." + body).sign(sa.private_key));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${body}.${sig}` }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Google sign-in failed (${r.status}): ${JSON.stringify(j).slice(0, 160)}`);
  return { token: j.access_token, email: sa.client_email };
}

// Returns { files: [{ name, kind, text }], missing: [names], email }
export async function chats(cfg) {
  const t = await token(); if (!t) return null;
  const H = { Authorization: `Bearer ${t.token}` }, files = [], missing = [];
  for (const f of cfg.drive.files) {
    const q = `'${cfg.drive.folder_id}' in parents and name = '${f.name.replace(/'/g, "\\'")}' and trashed = false`;
    const u = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc&supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=allDrives`;
    const r = await fetch(u, { headers: H }); const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Drive list ${r.status}: ${JSON.stringify(j.error || j).slice(0, 160)}`);
    const hit = (j.files || [])[0];
    if (!hit) { missing.push(f.name); continue; }
    const d = await fetch(`https://www.googleapis.com/drive/v3/files/${hit.id}?alt=media&supportsAllDrives=true`, { headers: H });
    if (!d.ok) { missing.push(f.name); continue; }
    files.push({ name: f.name, kind: f.kind, text: await d.text() });
  }
  return { files, missing, email: t.email };
}

// WhatsApp export lines look like "12/03/2026, 11:02 AM - 201476932636902: text", and a message can run over several lines.
export function parseChat(text, kind, clientSenders = []) {
  const re = /^(\d{1,2})\/(\d{1,2})\/(\d{4}), (\d{1,2}):(\d{2})\s?([AP]M)? - ([^:]{1,60}): /;
  const out = []; let cur = null;
  for (const line of String(text).replace(/\r/g, "").split("\n")) {
    const m = line.match(re);
    if (m) {
      let h = Number(m[4]); if (m[6] === "PM" && h < 12) h += 12; if (m[6] === "AM" && h === 12) h = 0;
      const at = `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}T${String(h).padStart(2, "0")}:${m[5]}`;
      cur = { at, sender: m[7].trim(), kind, text: line.slice(m[0].length).trim() }; out.push(cur);
    } else if (cur && line.trim()) cur.text += "\n" + line.trim();
  }
  for (const x of out) {
    x.from = kind === "client" && clientSenders.includes(x.sender) ? "client" : "flow";
    x.id = "w" + crypto.createHash("sha1").update(kind + "|" + x.at + "|" + x.sender + "|" + x.text.slice(0, 80)).digest("hex").slice(0, 14);
  }
  return out.filter((x) => x.text && !/^<[^>]*omitted>$/i.test(x.text.replace(/\\/g, "")));
}
