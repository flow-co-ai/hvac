// Monday: the team's notes on the Al Manakeesh items of the Web + SEO and PAID boards.
async function gql(query, variables) {
  const r = await fetch("https://api.monday.com/v2", { method: "POST",
    headers: { Authorization: process.env.MONDAY_API_TOKEN, "Content-Type": "application/json", "API-Version": "2024-10" },
    body: JSON.stringify({ query, variables }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error(`Monday ${r.status} ${JSON.stringify(j.errors || j).slice(0, 200)}`);
  return j.data;
}

// Returns [{ id, at, who, team, item, status, text }] newest last.
export async function updates(cfg) {
  if (!process.env.MONDAY_API_TOKEN) return null;
  const groupRe = new RegExp(cfg.monday.group_regex, "i"), teamRe = new RegExp(cfg.monday.team_regex, "i"), out = [];
  for (const board of cfg.monday.boards) {
    const g = await gql(`query($b:[ID!]){ boards(ids:$b){ name groups{ id title } } }`, { b: [String(board)] });
    const b = g.boards && g.boards[0]; if (!b) continue;
    for (const grp of b.groups.filter((x) => groupRe.test(x.title))) {
      let cursor = null;
      do {
        const d = await gql(`query($b:[ID!],$g:[String!],$c:String){ boards(ids:$b){ groups(ids:$g){ items_page(limit:50, cursor:$c){ cursor items{ id name
          column_values{ id text type } updates(limit:40){ id text_body created_at creator{ name } } } } } } }`, { b: [String(board)], g: [grp.id], c: cursor });
        const page = d.boards[0].groups[0].items_page; cursor = page.cursor;
        for (const it of page.items) {
          const status = (it.column_values.find((c) => c.type === "status" && c.text) || {}).text || "";
          for (const u of it.updates || []) {
            const who = (u.creator && u.creator.name) || "";
            out.push({ id: "m" + u.id, at: u.created_at, who, team: teamRe.test(who), board: b.name, item: it.name, status, text: (u.text_body || "").slice(0, 6000) });
          }
        }
      } while (cursor);
    }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : 1));
}
