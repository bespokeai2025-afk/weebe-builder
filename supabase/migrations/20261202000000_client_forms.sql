-- Client Forms: upload a fillable PDF once, send each client a private link, collect their answers.
--
--   client_form_templates   — an uploaded PDF and the fields read from it (labels editable)
--   client_form_links       — one private link per recipient; tracks sent → opened → submitted
--   client_form_submissions — what came back: the answers, the filled PDF, or an uploaded copy
--
-- Files live in the private "client-forms" storage bucket (created by the app on first use) and
-- are only ever handed out as short-lived signed URLs — forms can carry credentials and contracts.
-- The public form page reaches these tables only through server functions keyed on the link token.

CREATE TABLE IF NOT EXISTS public.client_form_templates (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  name         text NOT NULL,
  category     text NOT NULL DEFAULT 'other',
  description  text,
  pdf_path     text NOT NULL,
  file_name    text,
  page_count   integer NOT NULL DEFAULT 0,
  fields       jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  archived_at  timestamptz
);
CREATE INDEX IF NOT EXISTS client_form_templates_ws_idx
  ON public.client_form_templates (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.client_form_links (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  template_id       uuid NOT NULL REFERENCES public.client_form_templates(id) ON DELETE CASCADE,
  token             uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  recipient_name    text NOT NULL,
  recipient_email   text,
  recipient_company text,
  message           text,
  prefill           jsonb NOT NULL DEFAULT '{}'::jsonb,
  status            text NOT NULL DEFAULT 'sent'
                      CHECK (status IN ('sent', 'opened', 'submitted', 'revoked')),
  expires_at        timestamptz,
  opened_at         timestamptz,
  submitted_at      timestamptz,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_form_links_ws_idx
  ON public.client_form_links (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS client_form_links_template_idx
  ON public.client_form_links (template_id);

CREATE TABLE IF NOT EXISTS public.client_form_submissions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  link_id           uuid NOT NULL REFERENCES public.client_form_links(id) ON DELETE CASCADE,
  template_id       uuid NOT NULL REFERENCES public.client_form_templates(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('online', 'upload')),
  "values"          jsonb NOT NULL DEFAULT '{}'::jsonb,
  pdf_path          text,
  file_name         text,
  submitted_by_name text,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_form_submissions_link_idx
  ON public.client_form_submissions (link_id, created_at DESC);
CREATE INDEX IF NOT EXISTS client_form_submissions_ws_idx
  ON public.client_form_submissions (workspace_id, created_at DESC);

ALTER TABLE public.client_form_templates   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_form_links       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_form_submissions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_form_templates_member ON public.client_form_templates;
CREATE POLICY client_form_templates_member ON public.client_form_templates
  FOR ALL
  USING (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid()))
  WITH CHECK (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS client_form_links_member ON public.client_form_links;
CREATE POLICY client_form_links_member ON public.client_form_links
  FOR ALL
  USING (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid()))
  WITH CHECK (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS client_form_submissions_member ON public.client_form_submissions;
CREATE POLICY client_form_submissions_member ON public.client_form_submissions
  FOR ALL
  USING (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid()))
  WITH CHECK (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid()));
