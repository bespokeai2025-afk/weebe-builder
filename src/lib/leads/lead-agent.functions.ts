/**
 * "Create agent from this lead". The handler loads lead-agent.server with `await import()` — this
 * file is also bundled for the browser.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export const createAgentFromLead = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: unknown) =>
    z
      .object({
        leadId: z.string().uuid(),
        templateAgentId: z.string().uuid().nullable(),
        replaceExisting: z.boolean().default(false),
      })
      .parse(input),
  )
  .handler(async ({ context, data }) => {
    const { supabase, workspaceId, userId } = context;
    if (!workspaceId) throw new Error("No active workspace");
    const { createAgentFromLeadCore } = await import("./lead-agent.server");
    return createAgentFromLeadCore(supabase, workspaceId, userId, data);
  });
