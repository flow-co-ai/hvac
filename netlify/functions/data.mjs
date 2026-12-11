// Serves the encrypted dashboard data from Netlify Blobs.
// The data refreshes without a new deploy (deploys cost Netlify credits; storage reads don't).
// The file is still encrypted; the page decrypts it with the dashboard password, same as before.
import { getStore } from "@netlify/blobs";

export default async () => {
  const body = await getStore("dashboard").get("data.enc.json");
  if (!body) {
    return new Response(JSON.stringify({ error: "no data yet" }), { status: 404, headers: { "content-type": "application/json" } });
  }
  return new Response(body, {
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" },
  });
};

export const config = { path: "/data.enc.json" };
