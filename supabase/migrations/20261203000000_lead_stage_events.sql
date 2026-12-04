-- Lead stage history: every change to a lead's pipeline position, from any source (a drag on the
-- board, an AI call writing a status, an automation, an import).
--
-- Until now moving a lead overwrote leads.pipeline_stage / leads.status and nothing remembered the
-- move, so conversion between stages and time-in-stage could not be measured.
--
-- The raw values are recorded (pipeline_stage, status, listing stage); which pipeline column they
-- mean is decided in one place in the app (pipeline-stages.shared.ts), not repeated here.

create table if not exists public.lead_stage_events (
  id                  uuid        primary key default gen_random_uuid(),
  workspace_id        uuid        not null references public.workspaces(id) on delete cascade,
  lead_id             uuid        not null references public.leads(id) on delete cascade,
  from_pipeline_stage text,
  to_pipeline_stage   text,
  from_status         text,
  to_status           text,
  from_listing_stage  text,
  to_listing_stage    text,
  changed_by          uuid,
  created_at          timestamptz not null default now()
);

create index if not exists lead_stage_events_workspace_idx on public.lead_stage_events (workspace_id, created_at);
create index if not exists lead_stage_events_lead_idx on public.lead_stage_events (lead_id, created_at);

alter table public.lead_stage_events enable row level security;

drop policy if exists "workspace members read lead_stage_events" on public.lead_stage_events;
create policy "workspace members read lead_stage_events"
  on public.lead_stage_events for select
  using (
    workspace_id in (
      select workspace_id from public.workspace_members where user_id = auth.uid()
    )
  );

grant select on public.lead_stage_events to authenticated;
grant all on public.lead_stage_events to service_role;

-- Written only by the trigger below.
create or replace function public.log_lead_stage_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- History must never stop a lead from saving.
  if new.workspace_id is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    insert into public.lead_stage_events
      (workspace_id, lead_id, to_pipeline_stage, to_status, to_listing_stage, changed_by, created_at)
    values
      (new.workspace_id, new.id, new.pipeline_stage, new.status::text, new.meta ->> 'listing_stage',
       auth.uid(), coalesce(new.created_at, now()));
    return new;
  end if;

  if new.pipeline_stage is distinct from old.pipeline_stage
     or new.status::text is distinct from old.status::text
     or (new.meta ->> 'listing_stage') is distinct from (old.meta ->> 'listing_stage') then
    insert into public.lead_stage_events
      (workspace_id, lead_id,
       from_pipeline_stage, to_pipeline_stage,
       from_status, to_status,
       from_listing_stage, to_listing_stage,
       changed_by)
    values
      (new.workspace_id, new.id,
       old.pipeline_stage, new.pipeline_stage,
       old.status::text, new.status::text,
       old.meta ->> 'listing_stage', new.meta ->> 'listing_stage',
       auth.uid());
  end if;
  return new;
exception when others then
  raise warning 'lead_stage_events: % (lead %)', sqlerrm, new.id;
  return new;
end;
$$;

drop trigger if exists leads_stage_history on public.leads;
create trigger leads_stage_history
  after insert or update on public.leads
  for each row execute function public.log_lead_stage_change();

-- Existing leads start their history where they are now, dated when they were created, so the
-- funnel counts them from day one.
insert into public.lead_stage_events
  (workspace_id, lead_id, to_pipeline_stage, to_status, to_listing_stage, created_at)
select l.workspace_id, l.id, l.pipeline_stage, l.status::text, l.meta ->> 'listing_stage', coalesce(l.created_at, now())
from public.leads l
where l.workspace_id is not null
  and not exists (select 1 from public.lead_stage_events e where e.lead_id = l.id);

notify pgrst, 'reload schema';
