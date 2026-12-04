-- Add Lead form: each workspace's own dropdown lists (industries, lead sources, team sizes, needs,
-- integration kinds and their tools). Nothing industry-specific ships in code; values people type
-- on leads are offered again on top of these.
--
-- Shape: { "industries": [..], "leadSources": [..], "teamSizes": [..], "needs": [..],
--          "integrationKinds": [{ "kind": "Calendar", "tools": [..] }, ..] }

ALTER TABLE public.workspace_settings
  ADD COLUMN IF NOT EXISTS sales_intake_options jsonb NOT NULL DEFAULT '{}'::jsonb;

NOTIFY pgrst, 'reload schema';
