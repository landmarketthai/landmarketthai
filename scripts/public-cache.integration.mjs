// End-to-end cache test: real `next build` + `next start` against an in-memory PostgreSQL (PGlite).
// Never touches Neon: every other host is blocked by public-cache-preload.mjs.
//   npm install --no-save @electric-sql/pglite
//   npm run test:cache                  (add -- --skip-build to reuse .next)
//   npm run test:cache -- --measure     (only the simulated day; works on older revisions via --root <dir>)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const root = resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : join(import.meta.dirname, ".."));
const { PGlite } = await import(process.env.PGLITE_MODULE ? pathToFileURL(process.env.PGLITE_MODULE).href : "@electric-sql/pglite");
const here = import.meta.dirname;
const read = (path) => readFileSync(join(here, "..", path), "utf8");

// ---------- database ----------
const db = new PGlite();
await db.exec(read("supabase/schema.sql").replace('create extension if not exists "uuid-ossp";', "create function uuid_generate_v4() returns uuid language sql as 'select gen_random_uuid()';"));
for (const name of ["20260929_marketplace_v2", "20260930_marketplace_v2_p1_constraints", "20260930_sale_only", "20261001_buyer_demand_review", "20261002_property_types_usable_area", "20261002_thai_provinces_seed"]) {
  await db.exec(read(`db/migrations/${name}.sql`));
}
const ids = { visible: "00000000-0000-4000-8000-0000000000a1", draft: "00000000-0000-4000-8000-0000000000a2" };
await db.exec(`
  -- publishSubmission needs these two, but the checked-in schema files do not provide them.
  alter table lands add column if not exists owner_lead_id uuid;
  alter table land_documents alter column doc_type drop default, alter column doc_type type text;
  insert into lands (id, title_th, slug, province_id, district, land_type, size_rai, price_per_rai, total_price, zoning, is_eec, is_featured, description, lat, lng, location_precision, status, public_ref, referral_reward_max, frontage_m, updated_at, created_at)
  select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'Listing ' || n, 'listing-' || n, (select id from provinces where slug = case when n % 3 = 0 then 'chonburi' else 'rayong' end),
    case when n % 2 = 0 then 'อ.นิคมพัฒนา' else 'บ้านค่าย ต.หนองละลอก' end, ((array['industrial','eec','logistics'])[1 + n % 3])::land_type_enum, n * 5, 1000000 + n * 1000, n * 5000000,
    ((array['purple','green'])[1 + n % 2])::zoning_enum, n % 2 = 0, n <= 3, 'near Estate ' || n, 12 + n * 0.05, 101 + n * 0.05, 'exact'::location_precision_enum,
    (case when n = 7 then 'reserved' when n = 8 then 'sold' when n = 9 then 'archived' else 'active' end)::listing_status_enum, 1000 + n, 100000, n * 10, now() - n * interval '1 hour', now() - n * interval '1 day'
  from generate_series(1, 12) n;
  insert into lands (title_th, slug, province_id, land_type, size_rai, status, public_ref)
  select 'Hidden seed', '109-rai-eec-rayong', id, 'industrial'::land_type_enum, 109.63, 'archived'::listing_status_enum, 109 from provinces where slug = 'rayong';
  insert into property_submissions (id, title, province_id, property_type, transaction_type, total_rai, area_rai, sale_price, price_per_rai, contact_name, contact_phone, status, linked_land_id, description, lat, lng, location_precision)
  select '${ids.visible}'::uuid, 'Listing 1', id, 'land', 'sale', 5, 5, 5000000, 1000000, 'T', '0800000000', 'published', '00000000-0000-4000-8000-000000000001'::uuid, 'd', 12.05, 101.05, 'exact' from provinces where slug = 'rayong'
  union all select '${ids.draft}'::uuid, 'Fresh plot', id, 'land', 'sale', 9, 9, 9000000, 1000000, 'T', '0800000000', 'approved', null, 'd', 12.6, 101.6, 'exact' from provinces where slug = 'rayong';
  insert into property_submission_media (submission_id, media_kind, file_name, storage_key, public_url, mime_type, size_bytes, is_cover)
  values ('${ids.draft}', 'image', 'a.png', 'a.png', '/images/site-logo.jpg', 'image/png', 1, true);
  insert into buyer_requirements (name, phone, property_type, max_price, consent_pdpa, consent_pdpa_at, consent_public, consent_public_at, province_ids)
  select 'B', '0800000001', 'land', 7777777, true, now(), true, now(), array[id] from provinces where slug = 'rayong';
  update buyer_requirements set status = 'approved', reviewed_at = now(), reviewed_by = 'admin';
`);

// ---------- mock Neon HTTP + Neon Auth ----------
let queries = [];
let authCalls = [];
let offline = false;
const parsers = Object.fromEntries(Array.from({ length: 6000 }, (_, oid) => [oid, (value) => value]));
const mock = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const send = (status, body, headers = {}) => { response.writeHead(status, { "content-type": "application/json", ...headers }); response.end(JSON.stringify(body)); };
  if (request.url !== "/sql") {
    authCalls.push(request.url);
    const admin = /session_token=admin/.test(request.headers.cookie ?? "");
    const member = /session_token=member/.test(request.headers.cookie ?? "");
    const user = { id: admin ? "admin" : "member", email: `${admin ? "admin" : "member"}@example.test`, emailVerified: true, name: admin ? "Admin" : "Member", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
    const session = { id: "s", token: "t", userId: user.id, expiresAt: "2099-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
    // Returning from Google: the verifier plus the challenge cookie buys a session cookie.
    const returning = request.url.includes("neon_auth_session_verifier=ok") && /session_challenge=x/.test(request.headers.cookie ?? "");
    return send(200, admin || member || returning ? { user, session } : null, returning ? { "set-cookie": "__Secure-neon-auth.session_token=admin; Path=/; HttpOnly; Secure; SameSite=Lax" } : {});
  }
  const { query, params = [] } = JSON.parse(Buffer.concat(chunks).toString());
  queries.push(query);
  if (offline) return send(500, { message: "mock outage" });
  try {
    const result = await db.query(query, params, { rowMode: "array", parsers });
    send(200, { command: "SELECT", rowCount: result.rows.length, rowAsArray: true, fields: result.fields, rows: result.rows });
  } catch (error) {
    send(400, { message: error.message, code: error.code });
  }
});
await new Promise((done) => mock.listen(0, "127.0.0.1", done));
const env = {
  ...process.env, MOCK_ORIGIN: `http://127.0.0.1:${mock.address().port}`, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  DATABASE_URL: "postgresql://mock:mock@db.mock.invalid/mock", NEON_AUTH_BASE_URL: `http://127.0.0.1:${mock.address().port}/auth`, // direct: middleware runs in a sandbox the preload cannot patch
  NEON_AUTH_COOKIE_SECRET: "integration-test-only-secret-0123456789", ADMIN_EMAILS: "admin@example.test",
  NODE_OPTIONS: `--import ${pathToFileURL(join(here, "public-cache-preload.mjs")).href}`,
};
const next = join(root, "node_modules/next/dist/bin/next");
const run = (argv) => new Promise((done, fail) => {
  const child = spawn(process.execPath, [next, ...argv], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (data) => { log += data; });
  child.stderr.on("data", (data) => { log += data; });
  child.on("exit", (code) => code ? fail(new Error(log)) : done(log));
});

let server;
let serverLog = "";
let origin;
const get = async (path, headers = {}) => {
  const response = await fetch(origin + path, { headers, redirect: "manual" });
  return { status: response.status, headers: response.headers, text: await response.text() };
};
/** Runs `action` and returns the SQL it caused, including background revalidation. */
async function sqlDuring(action) {
  queries = [];
  await action();
  for (let seen = -1; seen !== queries.length;) { seen = queries.length; await new Promise((done) => setTimeout(done, 60)); }
  return queries.length;
}
const advance = (minutes) => new Promise((done) => { server.once("message", done); server.send({ advanceMs: minutes * 60_000 }); });

try {
  rmSync(join(root, ".next/cache/fetch-cache"), { recursive: true, force: true });
  if (!args.includes("--skip-build")) {
    await run(["build"]);
    console.log(`build: ${queries.length} SQL queries`);
  }
  const port = 4100 + Math.floor(Math.random() * 800);
  origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [next, "start", "-p", String(port), "-H", "127.0.0.1"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (data) => { serverLog += data; });
  for (let i = 0; !serverLog.includes("Ready"); i++) { assert.ok(i < 900 && server.exitCode === null, "server did not start"); await new Promise((done) => setTimeout(done, 100)); }

  if (args.includes("--measure")) await measure();
  else await verify();
} catch (error) {
  console.error(serverLog.slice(-4000));
  throw error;
} finally {
  if (server && server.exitCode === null) { const gone = new Promise((done) => server.once("exit", done)); server.kill(); await gone; }
  mock.close();
}

// ---------- simulated day ----------
async function measure() {
  const visits = ["/", "/about", "/search", "/property/listing-2", "/land/rayong", "/terms", "/buyer-demand", "/api/properties/search?west=100&east=103&south=11&north=14&limit=100", "/sell", "/property/37-rai-eec-rayong", "/sitemap.xml", "/listing/1002-old"];
  for (const path of visits) console.log(`warm ${path}: ${await sqlDuring(() => get(path)) && await sqlDuring(() => get(path))} SQL on repeat`);
  for (const gap of [1, 7]) {
    let total = 0, wakes = 0, last = -Infinity, authTotal = 0, active = 0;
    const steps = Math.floor(720 / gap);
    for (let i = 0; i < steps; i++) {
      await advance(gap);
      authCalls = [];
      const count = await sqlDuring(async () => { await get(visits[i % visits.length]); await get("/api/auth/get-session"); });
      authTotal += authCalls.length;
      total += count;
      if (!count) continue;
      const minute = i * gap;
      if (minute - last > 5) { wakes++; active += 5; } else active += minute - last;
      last = minute;
    }
    console.log(JSON.stringify({ visitEveryMinutes: gap, visits: steps, simulatedHours: 12, sqlQueries: total, estimatedWakeups: wakes, estimatedActiveMinutes: active, anonymousAuthUpstreamCalls: authTotal }));
  }
}

// ---------- behaviour ----------
async function verify() {
  const admin = { cookie: "__Secure-neon-auth.session_token=admin", "content-type": "application/json" };
  const check = async (name, action) => { await action(); console.log(`ok - ${name}`); };
  const search = async (query) => (JSON.parse((await get(`/api/properties/search?${query}`)).text)).properties.map((row) => row.slug);
  const patch = async (path, body, headers = admin) => (await fetch(origin + path, { method: "PATCH", headers, body: JSON.stringify(body) })).status;
  const submission = (action, id = ids.visible) => patch(`/api/admin/property-submissions/${id}`, { action });
  const pages = ["/", "/about", "/terms", "/search", "/search?q=Estate", "/land", "/land/rayong", "/land/rayong/industrial", "/property/listing-2", "/property/no-such-listing", "/listing/1002-old", "/buyer-demand", "/buyer-demand?page=9", "/buyer-demand/no-such-demand", "/blog", "/blog/no-such-post", "/sell", "/buy-request", "/become-partner", "/sitemap.xml",
    "/api/properties/search?q=listing", "/api/properties/search?west=100&east=103&south=11&north=14&limit=100"];

  await check("warm public pages, unknown URLs, search and map bounds make no SQL queries", async () => {
    await advance(61); // pages prerendered by an earlier run count as expired
    for (let pass = 0; pass < 2; pass++) await sqlDuring(async () => { for (const path of pages) await get(path); });
    for (const path of pages) assert.equal(await sqlDuring(() => get(path)), 0, path);
    for (let i = 0; i < 20; i++) assert.equal(await sqlDuring(() => get(`/api/properties/search?west=${100 + i / 100}&east=103&south=11&north=14&limit=100`)), 0);
  });

  await check("40 concurrent warm requests make no SQL queries", async () => {
    assert.equal(await sqlDuring(() => Promise.all(Array.from({ length: 40 }, (_, i) => get(pages[i % pages.length])))), 0);
  });

  await check("visibility: hidden, reserved and archived listings stay out; sold stays searchable", async () => {
    const found = await search("limit=100");
    for (const slug of ["listing-9", "listing-7", "109-rai-eec-rayong"]) assert.ok(!found.includes(slug), slug);
    assert.ok(found.includes("listing-8"));
    assert.equal((await get("/property/listing-9")).status, 404);
    assert.equal((await get("/property/109-rai-eec-rayong")).status, 404);
    assert.equal((await get("/property/listing-2")).status, 200);
  });

  await check("anonymous and authenticated sessions stay separate; anonymous never reaches Neon Auth", async () => {
    authCalls = [];
    const anonymous = await get("/api/auth/get-session");
    assert.deepEqual([anonymous.status, anonymous.text, anonymous.headers.get("cache-control"), authCalls.length], [200, "null", "private, no-store", 0]);
    const member = await get("/api/auth/get-session", { cookie: "__Secure-neon-auth.session_token=member" });
    assert.equal(JSON.parse(member.text).user.id, "member");
    assert.ok(authCalls.length > 0);
    assert.equal((await get("/api/auth/get-session")).text, "null");
    for (const headers of [{ cookie: "__Secure-neon-auth.session_challenge=x" }, { authorization: "Bearer x" }]) {
      authCalls = [];
      await get("/api/auth/get-session", headers);
      assert.equal(authCalls.length, 1);
    }
    assert.equal((await get("/admin/leads")).status, 307);
    for (const [headers, status] of [[{}, 401], [{ cookie: "__Secure-neon-auth.session_token=member" }, 403]]) {
      assert.equal((await get("/api/admin/buyer-requirements", headers)).status, status);
      assert.equal(await patch(`/api/admin/property-submissions/${ids.visible}`, { action: "archive" }, headers), status);
    }
  });

  await check("returning from Google exchanges the verifier for a session and opens the admin page", async () => {
    const back = await get("/admin/properties?neon_auth_session_verifier=ok", { cookie: "__Secure-neon-auth.session_challenge=x" });
    assert.equal(back.status, 307);
    assert.equal(new URL(back.headers.get("location"), origin).pathname + new URL(back.headers.get("location"), origin).search, "/admin/properties");
    assert.ok(back.headers.getSetCookie().some((cookie) => cookie.startsWith("__Secure-neon-auth.session_token=admin")));
    assert.equal((await get("/admin/properties", { cookie: admin.cookie })).status, 200);
    assert.match((await get("/admin/properties")).headers.get("location"), /\/login/);
  });

  await check("archive removes the listing everywhere on the next request, and relist restores it", async () => {
    const shown = async () => ({
      home: (await get("/")).text.includes("/property/listing-1\""), archive: (await get("/land/rayong")).text.includes("listing-1\""),
      detail: (await get("/property/listing-1")).status, search: (await search("limit=100")).includes("listing-1"),
      page: (await get("/search")).text.includes("/property/listing-1\""), sitemap: (await get("/sitemap.xml")).text.includes("/property/listing-1<"),
    });
    const visible = { home: true, archive: true, detail: 200, search: true, page: true, sitemap: true };
    await sqlDuring(shown); // with --skip-build the disk may still hold a page from an earlier run
    assert.deepEqual(await shown(), visible);
    assert.equal(await submission("archive"), 200);
    assert.deepEqual(await shown(), { home: false, archive: false, detail: 404, search: false, page: false, sitemap: false });
    assert.equal(await submission("relist"), 200);
    assert.deepEqual(await shown(), visible);
  });

  await check("sold and price changes reach detail and search right after invalidation", async () => {
    await db.exec("update lands set total_price = 4321000 where slug = 'listing-1'");
    assert.equal(await submission("sold"), 200);
    const row = JSON.parse((await get("/api/properties/search?q=Listing%201&status=sold")).text).properties.find((item) => item.slug === "listing-1");
    assert.deepEqual([row.status, row.total_price], ["sold", 4321000]);
    assert.match((await get("/property/listing-1")).text, /ขายแล้ว/);
    assert.equal(await submission("relist"), 200);
  });

  await check("publishing replaces a cached 404 and enters the sitemap", async () => {
    const slug = `fresh-plot-${ids.draft.slice(0, 8)}`;
    await sqlDuring(() => get(`/property/${slug}`));
    assert.equal((await get(`/property/${slug}`)).status, 404);
    assert.equal(await submission("publish", ids.draft), 200);
    assert.equal((await get(`/property/${slug}`)).status, 200);
    assert.ok((await get("/sitemap.xml")).text.includes(slug));
  });

  await check("a listing change that commits before a later statement fails still invalidates", async () => {
    await get("/property/listing-1");
    await db.exec("alter table site_stats rename to site_stats_gone");
    assert.equal(await submission("archive"), 500);
    assert.equal((await get("/property/listing-1")).status, 404);
    await db.exec("alter table site_stats_gone rename to site_stats");
    assert.equal(await submission("relist"), 200);
  });

  await check("buyer demand publish and unpublish update home, list, detail and sitemap", async () => {
    const act = async (action) => {
      const [item] = JSON.parse((await get("/api/admin/buyer-requirements", admin)).text).requirements;
      assert.equal(await patch(`/api/admin/buyer-requirements/${item.id}`, { action, expected_updated_at: item.updated_at }), 200);
      return (await db.query("select slug from buyer_demand")).rows[0].slug;
    };
    const shown = async (slug) => [(await get("/")).text.includes(slug), (await get("/buyer-demand")).text.includes(slug), (await get(`/buyer-demand/${slug}`)).status, (await get("/sitemap.xml")).text.includes(slug)];
    const slug = await act("publish");
    assert.deepEqual(await shown(slug), [true, true, 200, true]);
    await act("unpublish");
    assert.deepEqual(await shown(slug), [false, false, 404, false]);
  });

  await check("TTL expiry refreshes once, then stays warm", async () => {
    await get("/"); await get("/about");
    await advance(30);
    assert.equal(await sqlDuring(() => get("/about")), 0);
    await advance(31);
    const refresh = await sqlDuring(async () => { await get("/"); });
    assert.ok(refresh > 0 && refresh <= 4, `refresh used ${refresh}`);
    assert.equal(await sqlDuring(async () => { await get("/"); await get("/search?q=x"); }), 0);
  });

  await check("outage with an expired cache keeps the last good data", async () => {
    for (const path of ["/", "/property/listing-2", "/sitemap.xml"]) await get(path);
    await advance(61);
    offline = true;
    for (let i = 0; i < 2; i++) {
      assert.equal((await get("/property/listing-2")).status, 200);
      assert.ok((await search("limit=100")).includes("listing-2"));
      assert.ok((await get("/sitemap.xml")).text.includes("listing-2"));
      assert.ok((await get("/")).text.includes("listing-2"));
    }
    offline = false;
  });

  await check("outage with an empty cache is not remembered after recovery", async () => {
    assert.equal(await submission("sold"), 200); // expires listing data
    offline = true;
    assert.ok(!(await search("limit=100")).includes("listing-2")); // canonical seeds only
    await get("/become-partner"); await get("/about");
    offline = false;
    assert.ok((await search("limit=100")).includes("listing-2"));
    assert.ok((await get("/")).text.includes("listing-2"));
    await advance(1.1);
    await sqlDuring(() => get("/become-partner")); // stale once, regenerating in the background
    await new Promise((done) => setTimeout(done, 500));
    assert.ok((await get("/become-partner")).text.includes("listing-2"));
    assert.equal(await submission("relist"), 200);
  });

  await check("lead submission still writes to the live database", async () => {
    const response = await fetch(`${origin}/api/leads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lead_type: "buyer", name: "Test", phone: "0812345678", consent_pdpa: true }) });
    assert.equal(response.status, 200, await response.text());
    assert.equal((await db.query("select count(*)::int as n from leads where name = 'Test'")).rows[0].n, 1);
  });
}
