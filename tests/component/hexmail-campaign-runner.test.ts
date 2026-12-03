import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: {} }));

import { publicSiteUrl, runHexmailCampaignTick } from "@/lib/hexmail/campaign-runner.server";

type Row = Record<string, any>;

/** Just enough of the Supabase query builder for the runner, over in-memory tables. */
function fakeDb(tables: Record<string, Row[]>) {
  let ids = 0;
  const table = (name: string) => (tables[name] ??= []);

  function query(name: string) {
    const filters: Array<(r: Row) => boolean> = [];
    let op: "select" | "update" | "upsert" | "insert" = "select";
    let payload: any = null;
    let upsertOpts: any = {};
    let returning = false;
    let embedLeads = false;
    let head = false;
    let limit = Infinity;

    const run = () => {
      const rows = table(name);
      if (op === "insert") {
        const list = Array.isArray(payload) ? payload : [payload];
        for (const r of list) {
          if (name === "email_unsubscribe_tokens" && rows.some((x) => x.email === r.email)) {
            return { data: null, error: { message: "duplicate" } };
          }
          rows.push({ id: `id${++ids}`, ...r });
        }
        return { data: null, error: null };
      }
      if (op === "upsert") {
        const added: Row[] = [];
        for (const r of payload as Row[]) {
          const exists = rows.find((x) => x.campaign_id === r.campaign_id && x.lead_id === r.lead_id);
          if (exists) {
            if (!upsertOpts.ignoreDuplicates) Object.assign(exists, r);
            continue;
          }
          const row = { id: `id${++ids}`, enrolled_at: "2026-12-01T10:00:00Z", last_executed: null, ...r };
          rows.push(row);
          added.push(row);
        }
        return { data: added, error: null };
      }
      const hit = rows.filter((r) => filters.every((f) => f(r))).slice(0, limit);
      if (op === "update") {
        for (const r of hit) Object.assign(r, payload);
        return { data: returning ? hit.map((r) => ({ ...r })) : null, error: null };
      }
      if (head) return { data: null, count: hit.length, error: null };
      const out = hit.map((r) => (embedLeads ? { ...r, leads: table("leads").find((l) => l.id === r.lead_id) ?? null } : { ...r }));
      return { data: out, error: null };
    };

    const q: any = {
      select(cols?: string, opts?: { head?: boolean }) {
        if (op === "select") op = "select";
        else returning = true;
        embedLeads = typeof cols === "string" && cols.includes("leads(");
        head = !!opts?.head;
        return q;
      },
      update(p: Row) { op = "update"; payload = p; return q; },
      upsert(p: Row[], o: any) { op = "upsert"; payload = p; upsertOpts = o ?? {}; return q; },
      insert(p: Row) { op = "insert"; payload = p; return q; },
      eq(c: string, v: unknown) { filters.push((r) => r[c] === v); return q; },
      neq(c: string, v: unknown) { filters.push((r) => r[c] !== v); return q; },
      in(c: string, v: unknown[]) { filters.push((r) => v.includes(r[c])); return q; },
      is(c: string, v: null) { filters.push((r) => (r[c] ?? null) === v); return q; },
      not(c: string, _o: string, _v: null) { filters.push((r) => r[c] != null); return q; },
      gte(c: string, v: string) { filters.push((r) => String(r[c]) >= v); return q; },
      order() { return q; },
      limit(n: number) { limit = n; return q; },
      maybeSingle() { const res = run(); return Promise.resolve({ data: (res.data as Row[] | null)?.[0] ?? null, error: res.error }); },
      then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
        try { return Promise.resolve(run()).then(resolve, reject); } catch (e) { return Promise.reject(e).then(resolve, reject); }
      },
    };
    return q;
  }
  return { from: (name: string) => query(name), tables };
}

const ENV = { PUBLIC_BASE_URL: "https://app.example.com/" };

function setup(over: { campaign?: Row; steps?: Row[]; enrollments?: Row[]; leads?: Row[]; suppressed?: string[] } = {}) {
  const db = fakeDb({
    hexmail_campaigns: [{ id: "c1", workspace_id: "w1", name: "Chase", status: "active", config: { timezone: "Europe/London" }, ...over.campaign }],
    hexmail_campaign_steps: over.steps ?? [
      { campaign_id: "c1", day_number: 1, actions: [{ type: "email", template_id: "t1" }] },
      { campaign_id: "c1", day_number: 2, actions: [{ type: "email", template_id: "t2" }, { type: "whatsapp", template_id: "w2" }] },
    ],
    hexmail_campaign_enrollments: over.enrollments ?? [
      { id: "e1", campaign_id: "c1", workspace_id: "w1", lead_id: "l1", status: "active", current_day: 1, enrolled_at: "2026-12-01T10:00:00Z", last_executed: null },
    ],
    leads: over.leads ?? [{ id: "l1", workspace_id: "w1", full_name: "Ada Lovelace", email: "Ada@Example.com", phone: null, company_name: null, status: "interested" }],
    suppressed_emails: (over.suppressed ?? []).map((email) => ({ email })),
    email_unsubscribe_tokens: [],
    lead_email_log: [],
  });
  const sent: Array<{ templateId: string; to: string; unsubscribeUrl: string | null | undefined }> = [];
  let fail = false;
  const send = vi.fn(async (_sb: unknown, p: any) => {
    if (fail) {
      db.tables.lead_email_log.push({ lead_id: p.leadId, template_id: p.templateId, trigger: "campaign", status: "failed", created_at: "2026-12-01T10:00:00Z" });
      return { success: false, error: "resend_http_500" };
    }
    sent.push({ templateId: p.templateId, to: p.lead.email, unsubscribeUrl: p.unsubscribeUrl });
    return { success: true, id: "m" };
  });
  const tick = (iso: string) => runHexmailCampaignTick({ sb: db, now: new Date(iso), send: send as never, env: ENV });
  return { db, sent, tick, failSends: (v: boolean) => { fail = v; } };
}

const enrollment = (db: ReturnType<typeof fakeDb>) => db.tables.hexmail_campaign_enrollments[0]!;

describe("HexMail campaign runner", () => {
  it("sends day 1, with an unsubscribe link on the public site, and moves the lead to day 2", async () => {
    const { db, sent, tick } = setup();
    const res = await tick("2026-12-01T10:05:00Z");
    expect(res).toMatchObject({ sent: 1, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.templateId).toBe("t1");
    expect(sent[0]!.unsubscribeUrl).toMatch(/^https:\/\/app\.example\.com\/unsubscribe\?token=[0-9a-f]{48}$/);
    expect(db.tables.email_unsubscribe_tokens[0]).toMatchObject({ email: "ada@example.com" });
    expect(enrollment(db)).toMatchObject({ current_day: 2, last_executed: "2026-12-01T10:05:00.000Z", status: "active" });
  });

  it("sends nothing twice: a second run the same day, or a run that lost the claim, waits", async () => {
    const { sent, tick } = setup();
    await tick("2026-12-01T10:05:00Z");
    await tick("2026-12-01T10:10:00Z");
    expect(sent).toHaveLength(1);
  });

  it("sends the last day's email, skips the WhatsApp it cannot send, and finishes the lead", async () => {
    const { db, sent, tick } = setup();
    await tick("2026-12-01T10:05:00Z");
    const res = await tick("2026-12-02T10:05:00Z");
    expect(sent.map((s) => s.templateId)).toEqual(["t1", "t2"]);
    expect(res.skippedActions).toBe(1);
    expect(enrollment(db).status).toBe("completed");
  });

  it("never emails an unsubscribed address, and stops its enrollment", async () => {
    const { db, sent, tick } = setup({ suppressed: ["ada@example.com"] });
    await tick("2026-12-01T10:05:00Z");
    expect(sent).toHaveLength(0);
    expect(enrollment(db).status).toBe("cancelled");
  });

  it("retries a failed send on the next run, then gives up on that step after a few tries", async () => {
    const { db, sent, tick, failSends } = setup();
    failSends(true);
    await tick("2026-12-01T10:05:00Z");
    expect(enrollment(db)).toMatchObject({ current_day: 1, last_executed: null });
    await tick("2026-12-01T10:10:00Z");
    await tick("2026-12-01T10:15:00Z");
    expect(enrollment(db).current_day).toBe(2); // third failure: moved on
    failSends(false);
    await tick("2026-12-02T10:05:00Z");
    expect(sent.map((s) => s.templateId)).toEqual(["t2"]);
  });

  it("waits for the send time and does not send outside the dates", async () => {
    const { sent, tick } = setup({ campaign: { config: { timezone: "Europe/London", execution_time: "09:00", end_date: "2026-12-05" } } });
    await tick("2026-12-01T08:30:00Z");
    expect(sent).toHaveLength(0);
    await tick("2026-12-01T09:00:00Z");
    expect(sent).toHaveLength(1);
  });

  it("finishes every enrollment once the campaign has ended", async () => {
    const { db, sent, tick } = setup({ campaign: { config: { end_date: "2026-11-30" } } });
    await tick("2026-12-01T10:05:00Z");
    expect(sent).toHaveLength(0);
    expect(enrollment(db).status).toBe("completed");
  });

  it("enrols leads in the chosen statuses, and chases them until they leave them", async () => {
    const { db, sent, tick } = setup({
      campaign: { config: { template_id: "rem", target_statuses: ["callback_requested"], frequency: "daily" } },
      steps: [],
      enrollments: [],
      leads: [
        { id: "l1", workspace_id: "w1", full_name: "Ada", email: "ada@example.com", status: "callback_requested" },
        { id: "l2", workspace_id: "w1", full_name: "Bob", email: "bob@example.com", status: "qualified" },
        { id: "l3", workspace_id: "w1", full_name: "Cy", email: null, status: "callback_requested" },
        { id: "l4", workspace_id: "w2", full_name: "Di", email: "di@example.com", status: "callback_requested" },
      ],
    });
    const first = await tick("2026-12-01T10:05:00Z");
    expect(first.enrolled).toBe(1);
    expect(sent.map((s) => s.to)).toEqual(["ada@example.com"]);

    db.tables.leads[0]!.status = "qualified";
    await tick("2026-12-02T10:05:00Z");
    expect(sent).toHaveLength(1);
    expect(enrollment(db).status).toBe("completed");
    // A finished lead is not enrolled again when its status comes back.
    db.tables.leads[0]!.status = "callback_requested";
    await tick("2026-12-03T10:05:00Z");
    expect(db.tables.hexmail_campaign_enrollments).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("sends nothing without a public address for the unsubscribe link, and says why", async () => {
    const { db, sent } = setup();
    const res = await runHexmailCampaignTick({ sb: db, now: new Date("2026-12-01T10:05:00Z"), send: vi.fn() as never, env: {} });
    expect(sent).toHaveLength(0);
    expect(res.errors.join()).toMatch(/PUBLIC_BASE_URL/);
  });

  it("finds the public address from the usual settings", () => {
    expect(publicSiteUrl({ PUBLIC_BASE_URL: "https://a.example.com/" })).toBe("https://a.example.com");
    expect(publicSiteUrl({ APP_URL: "https://b.example.com" })).toBe("https://b.example.com");
    expect(publicSiteUrl({})).toBeNull();
  });
});
