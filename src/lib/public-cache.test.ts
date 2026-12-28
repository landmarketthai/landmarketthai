import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { z } from "zod";
import { isAnonymousSessionRequest } from "./auth/anonymous.ts";

function load<T>(path: string, modules: Record<string, unknown>): T {
  const exports = {};
  const source = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  runInNewContext(source.outputText, { exports, console: { error() {} }, require: (name: string) => {
    assert.ok(Object.hasOwn(modules, name), `Unmocked dependency: ${name}`);
    return modules[name];
  } });
  return exports as T;
}

test("a failed public read is rethrown and only shortens the enclosing page's lifetime", async () => {
  const entries: Array<{ key: string; revalidate: number; tags?: string[]; calls: number }> = [];
  const cache = load<typeof import("./public-cache.ts")>("./public-cache.ts", {
    react: { cache: (fn: unknown) => fn },
    "next/cache": { revalidateTag() {}, unstable_cache: (fn: (...args: unknown[]) => unknown, [key]: string[], options: { revalidate: number; tags?: string[] }) => {
      const entry = { key, ...options, calls: 0 };
      entries.push(entry);
      return (...args: unknown[]) => { entry.calls++; return fn(...args); };
    } },
  });
  let fail = false;
  const read = cache.publicRead("public-listings", "k", async (value: number) => { if (fail) throw new Error("offline"); return value; });
  const [brief, data] = entries;
  assert.deepEqual([data.revalidate, Array.from(data.tags ?? []), brief.revalidate], [3600, ["public-listings"], 60]);
  assert.equal(await read(7), 7);
  assert.equal(brief.calls, 0);
  fail = true;
  await assert.rejects(read(7), /offline/);
  assert.equal(brief.calls, 1);
});

test("listing actions invalidate after the write settles, even when it reports failure", async () => {
  const log: string[] = [];
  let fails = false;
  const write = (name: string) => async () => { log.push(name); if (fails) throw new Error("timeout after commit"); return "id"; };
  const route = load<{ PATCH: (request: unknown, context: unknown) => Promise<{ status: number }> }>("../app/api/admin/property-submissions/[id]/route.ts", {
    "next/server": { NextResponse: { json: (_body: unknown, options?: { status: number }) => ({ status: options?.status ?? 200 }) } }, zod: { z },
    "@/lib/auth/admin": { getSessionUser: async () => ({ id: "admin" }), isAdminUserAllowed: () => true },
    "@/lib/marketplace/listing-workflow": { canApplyAdminAction: () => true, publishReadinessIssues: () => [] },
    "@/lib/public-cache": { invalidatePublic: (tag: string) => log.push(tag) },
    "@/lib/neon/marketplace": { getReviewSubmission: async () => ({ status: "x" }), publishSubmission: write("publish"), setPublishedPropertyStatus: write("status"), reviewSubmission: write("review") },
  });
  const act = async (action: string) => {
    log.length = 0;
    const { status } = await route.PATCH({ json: async () => ({ action, note: "n" }) }, { params: Promise.resolve({ id: "1" }) });
    return [status, ...log];
  };
  assert.deepEqual(await act("publish"), [200, "publish", "public-listings"]);
  for (const action of ["sold", "archive", "relist"]) assert.deepEqual(await act(action), [200, "status", "public-listings"]);
  for (const action of ["approve", "reject"]) assert.deepEqual(await act(action), [200, "review"]);
  fails = true;
  assert.deepEqual(await act("archive"), [500, "status", "public-listings"]);
});

test("only get-session calls that cannot carry a session are answered without Neon Auth", () => {
  const anonymous = (headers: Record<string, string> = {}, path = "get-session", search = "") =>
    isAnonymousSessionRequest(new Request(`https://x.test/api/auth/${path}${search}`, { headers }), path.split("/"));
  assert.equal(anonymous(), true);
  assert.equal(anonymous({ cookie: "theme=dark" }), true);
  assert.equal(anonymous({ cookie: "a=b; __Secure-neon-auth.session_token=t" }), false);
  assert.equal(anonymous({ cookie: "__Secure-neon-auth.session_challange=c" }), false);
  assert.equal(anonymous({ authorization: "Bearer t" }), false);
  assert.equal(anonymous({}, "get-session", "?neon_auth_session_verifier=v"), false);
  assert.equal(anonymous({}, "sign-out"), false);
});
