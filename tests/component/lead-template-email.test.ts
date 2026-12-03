import { afterEach, describe, expect, it, vi } from "vitest";

import { renderLeadTemplateEmail, sendTemplateEmailToLeadCore } from "@/lib/lead-gen/lead-email.server";
import { joinContent } from "@/lib/hexmail/vars-helpers";

const lead = { full_name: "Ada Lovelace", email: "ada@example.com", phone: null, company_name: null };

describe("filling a HexMail email template for a lead", () => {
  it("fills the lead's fields, including first name", () => {
    const out = renderLeadTemplateEmail({ subject: "Hi {{first_name}}", content: "Dear {{ full_name }}, at {{email}}." }, lead);
    expect(out).toEqual({ subject: "Hi Ada", body: "Dear Ada Lovelace, at ada@example.com." });
  });

  it("uses the template's own default, and never sends a raw placeholder", () => {
    const content = joinContent("Hello {{first_name}}, your {{product}} from {{company_name}}.", {
      product: { label: "Product", type: "text", default: "quote" },
    });
    const out = renderLeadTemplateEmail({ subject: null, content }, lead);
    expect(out.body).toBe("Hello Ada, your quote from.");
    expect(out.body).not.toContain("{{");
    expect(out.subject).toBe("A message from us");
  });
});

describe("sending a template to a lead", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports a sent email as sent (the usage count update used to throw after sending)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "msg_1" }), { status: 200 })));
    const query = (result: unknown) => {
      // A Supabase query: awaitable, with no .catch() of its own.
      const q: any = {
        select: () => q, eq: () => q, update: () => q, insert: () => q,
        maybeSingle: () => Promise.resolve(result),
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok),
      };
      return q;
    };
    const sb = {
      from: (t: string) =>
        t === "hexmail_templates"
          ? query({ data: { id: "t1", subject: "Hi", content: "Hello {{first_name}}", usage_count: 0 }, error: null })
          : query({ data: t === "workspace_settings" ? { hexmail_resend_api_key: "re_x", hexmail_resend_from_email: "a@b.co" } : null, error: null }),
    };
    const res = await sendTemplateEmailToLeadCore(sb, {
      workspaceId: "w1",
      leadId: "l1",
      templateId: "t1",
      lead,
      trigger: "campaign",
      unsubscribeUrl: "https://app.example.com/unsubscribe?token=abc",
    });
    expect(res).toMatchObject({ success: true, id: "msg_1" });
    const body = JSON.parse(((fetch as any).mock.calls[0][1] as RequestInit).body as string);
    expect(body.html).toContain('href="https://app.example.com/unsubscribe?token=abc"');
    expect(body.text).toContain("Unsubscribe: https://app.example.com/unsubscribe?token=abc");
  });
});
