-- Client Forms: web forms (defined in the app, no PDF behind them), per-form settings, and the lead
-- a submission was added to.

ALTER TABLE public.client_form_templates ALTER COLUMN pdf_path DROP NOT NULL;

ALTER TABLE public.client_form_templates
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'pdf';

DO $$ BEGIN
  ALTER TABLE public.client_form_templates
    ADD CONSTRAINT client_form_templates_source_check CHECK (source IN ('pdf', 'web'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- e.g. { "addToPipeline": true, "pipelineStage": "lead" }
ALTER TABLE public.client_form_templates
  ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.client_form_submissions
  ADD COLUMN IF NOT EXISTS lead_id uuid REFERENCES public.leads(id) ON DELETE SET NULL;

NOTIFY pgrst, 'reload schema';
