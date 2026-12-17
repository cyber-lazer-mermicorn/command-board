import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { NextRequest, NextResponse } from "next/server";
import { describe, expect, it, vi } from "vitest";

// Compile the real route; only external provider and telemetry boundaries are
// injected. This avoids requiring production credentials or alias configuration.
const source = readFileSync(resolve("app/api/agent/sentinel/route.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function loadRoute(admin: unknown) {
  const authenticateSession = vi.fn(async () => ({ user: { user_id: "operator-test" } }));
  const captureException = vi.fn();
  const exports = {};
  const modules: Record<string, unknown> = {
    "next/server": { NextRequest, NextResponse },
    "@/lib/clients/supabase": {
      supabaseAdmin: admin,
      assertSupabaseSuccess: (result: { data: unknown }) => result.data,
    },
    "@/lib/clients/stytch": { stytch: { authenticateSession }, StytchAuthError: Error },
    "@/lib/clients/sentry": { captureException, addBreadcrumb: vi.fn() },
    "@/lib/env": { env: { AGENT_API_SECRET: "synthetic" } },
    "@/lib/json": { jsonOrFallback: (value: unknown, fallback: unknown) => value ?? fallback },
  };
  runInNewContext(compiled, {
    exports,
    require: (name: string) => {
      if (!(name in modules)) throw new Error("Unexpected import: " + name);
      return modules[name];
    },
  });
  return {
    PATCH: (exports as { PATCH: (request: NextRequest) => Promise<Response> }).PATCH,
    authenticateSession,
    captureException,
  };
}

function request(auth = true) {
  return new NextRequest("http://localhost/api/agent/sentinel", {
    method: "PATCH",
    headers: auth ? { authorization: "Bearer synthetic", "content-type": "application/json" } : {},
    body: JSON.stringify({ id: "incident-test", resolution_note: "synthetic resolution" }),
  });
}

describe("Sentinel incident resolution", () => {
  it("returns an actionable configuration failure without throwing on missing admin", async () => {
    const { PATCH, authenticateSession, captureException } = loadRoute(null);
    const response = await PATCH(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Supabase admin not configured" });
    expect(authenticateSession).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("preserves authentication before configuration disclosure", async () => {
    const { PATCH, authenticateSession } = loadRoute(null);
    const response = await PATCH(request(false));
    expect(response.status).toBe(401);
    expect(authenticateSession).not.toHaveBeenCalled();
  });

  it("preserves the conditional update and returned incident", async () => {
    const event = { id: "incident-test" };
    const single = vi.fn(async () => ({ data: event, error: null }));
    const select = vi.fn(() => ({ single }));
    const is = vi.fn(() => ({ select }));
    const eq = vi.fn(() => ({ is }));
    const update = vi.fn(() => ({ eq }));
    const from = vi.fn(() => ({ update }));
    const { PATCH } = loadRoute({ from });
    const response = await PATCH(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ event });
    expect(from).toHaveBeenCalledWith("sentinel_log");
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      resolved_by: "operator-test", resolution_note: "synthetic resolution",
    }));
    expect(eq).toHaveBeenCalledWith("id", "incident-test");
    expect(is).toHaveBeenCalledWith("resolved_at", null);
    expect(single).toHaveBeenCalledOnce();
  });
});
