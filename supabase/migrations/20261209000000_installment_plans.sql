create table public.installment_plans (
  id uuid primary key default gen_random_uuid(),
  debt_id uuid not null references public.debts(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete cascade,
  model text not null check (model in ('fixed_amount', 'fixed_term')),
  status text not null default 'pending' check (status in ('pending', 'active', 'paused', 'completed', 'rejected')),
  initial_paid_amount numeric(12, 2) not null default 0 check (initial_paid_amount >= 0),
  monthly_amount numeric(12, 2) not null check (monthly_amount > 0),
  duration_months integer check (duration_months between 1 and 1200),
  start_date date not null,
  payment_day integer not null check (payment_day between 1 and 31),
  end_date date,
  completion_reason text check (completion_reason in ('paid', 'finished')),
  description text not null default '' check (char_length(description) <= 240),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint installment_plan_term_matches_model check (
    (model = 'fixed_amount' and duration_months is null)
    or (model = 'fixed_term' and duration_months is not null)
  )
);

create index installment_plans_status_idx on public.installment_plans (status, created_at desc);
create unique index installment_plans_single_open_debt_idx
  on public.installment_plans (debt_id)
  where status in ('pending', 'active', 'paused');

create table public.installment_schedule (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.installment_plans(id) on delete cascade,
  due_on date not null,
  amount numeric(12, 2) not null check (amount > 0),
  paid_amount numeric(12, 2) not null default 0 check (paid_amount >= 0 and paid_amount <= amount),
  status text not null default 'planned' check (status in ('planned', 'paid', 'superseded')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index installment_schedule_plan_due_idx on public.installment_schedule (plan_id, due_on);

create table public.installment_change_requests (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.installment_plans(id) on delete cascade,
  requested_by uuid not null references auth.users(id) on delete cascade,
  change_type text not null check (change_type in ('terms', 'pause', 'resume', 'finish')),
  requested_monthly_amount numeric(12, 2),
  requested_duration_months integer,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  constraint installment_change_terms_data check (
    (change_type <> 'terms')
    or (requested_monthly_amount is not null and requested_monthly_amount > 0)
    or (requested_duration_months between 1 and 1200)
  )
);

create index installment_change_requests_plan_idx on public.installment_change_requests (plan_id, created_at desc);

alter table public.payments
  add column installment_plan_id uuid references public.installment_plans(id) on delete set null,
  add column installment_schedule_id uuid references public.installment_schedule(id) on delete set null,
  add column payment_type text check (payment_type in ('initial', 'scheduled', 'extra')),
  add column actual_paid_on date,
  add column voided_at timestamptz,
  add column voided_by uuid references auth.users(id) on delete set null,
  add column void_reason text check (char_length(void_reason) <= 240);

alter table public.installment_plans enable row level security;
alter table public.installment_schedule enable row level security;
alter table public.installment_change_requests enable row level security;

create policy "Participants can view installment plans"
  on public.installment_plans for select to authenticated
  using (exists (
    select 1
    from public.debts d
    where d.id = debt_id
      and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
  ));

create policy "Participants can view installment schedules"
  on public.installment_schedule for select to authenticated
  using (exists (
    select 1
    from public.installment_plans p
    join public.debts d on d.id = p.debt_id
    where p.id = plan_id
      and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
  ));

create policy "Participants can view installment change requests"
  on public.installment_change_requests for select to authenticated
  using (exists (
    select 1
    from public.installment_plans p
    join public.debts d on d.id = p.debt_id
    where p.id = plan_id
      and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
  ));

grant select on public.installment_plans, public.installment_schedule, public.installment_change_requests to authenticated;
grant select on public.debts, public.payments, public.friend_invitations, public.friendships, public.profiles, public.receipts to authenticated;
grant insert on public.debts, public.receipts to authenticated;
grant update on public.profiles to authenticated;
grant delete on public.receipts to authenticated;

do $$
begin
  begin
    alter publication supabase_realtime add table public.installment_plans;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.installment_schedule;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.installment_change_requests;
  exception when duplicate_object then null;
  end;
end;
$$;

create or replace function public.rebuild_installment_schedule(p_plan_id uuid, p_after_date date)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_plan public.installment_plans;
  v_debt public.debts;
  v_remaining numeric(12, 2);
  v_to_schedule numeric(12, 2);
  v_anchor date;
  v_month date;
  v_due_on date;
  v_month_end integer;
  v_amount numeric(12, 2);
  v_sequence integer := 0;
  v_last_due date;
begin
  select * into v_plan from public.installment_plans where id = p_plan_id for update;
  if not found then
    raise exception 'Ratenplan nicht gefunden';
  end if;

  select * into v_debt from public.debts where id = v_plan.debt_id for update;
  if not found then
    raise exception 'Zugehörige Schuld nicht gefunden';
  end if;

  update public.installment_schedule
    set status = 'superseded', updated_at = now()
    where plan_id = p_plan_id
      and status = 'planned';

  v_remaining := greatest(0, v_debt.amount - v_debt.paid_amount);
  v_to_schedule := v_remaining;

  select greatest(coalesce(max(due_on), p_after_date), p_after_date)
    into v_anchor
    from public.installment_schedule
    where plan_id = p_plan_id and status = 'paid';

  if v_to_schedule = 0 then
    select max(due_on) into v_last_due
      from public.installment_schedule
      where plan_id = p_plan_id and status <> 'superseded';
    update public.installment_plans
      set end_date = v_last_due, updated_at = now()
      where id = p_plan_id;
    return;
  end if;

  v_month := date_trunc('month', v_anchor)::date;
  v_month_end := extract(day from (v_month + interval '1 month' - interval '1 day'))::integer;
  v_due_on := make_date(
    extract(year from v_month)::integer,
    extract(month from v_month)::integer,
    least(v_plan.payment_day, v_month_end)
  );
  if v_due_on <= v_anchor then
    v_month := (v_month + interval '1 month')::date;
    v_month_end := extract(day from (v_month + interval '1 month' - interval '1 day'))::integer;
    v_due_on := make_date(
      extract(year from v_month)::integer,
      extract(month from v_month)::integer,
      least(v_plan.payment_day, v_month_end)
    );
  end if;

  while v_to_schedule > 0 loop
    if v_sequence >= 1200 then
      raise exception 'Der Ratenplan überschreitet die maximal unterstützte Laufzeit von 1200 Monaten';
    end if;
    v_amount := least(v_plan.monthly_amount, v_to_schedule);
    insert into public.installment_schedule (plan_id, due_on, amount)
      values (p_plan_id, v_due_on, v_amount);
    v_to_schedule := v_to_schedule - v_amount;
    v_last_due := v_due_on;
    v_sequence := v_sequence + 1;
    v_month := (v_month + interval '1 month')::date;
    v_month_end := extract(day from (v_month + interval '1 month' - interval '1 day'))::integer;
    v_due_on := make_date(
      extract(year from v_month)::integer,
      extract(month from v_month)::integer,
      least(v_plan.payment_day, v_month_end)
    );
  end loop;

  update public.installment_plans
    set end_date = v_last_due, updated_at = now()
    where id = p_plan_id;
end;
$$;

create or replace function public.create_installment_plan(
  p_existing_debt_id uuid,
  p_other_user_id uuid,
  p_direction text,
  p_total_amount numeric,
  p_initial_paid_amount numeric,
  p_model text,
  p_monthly_amount numeric,
  p_duration_months integer,
  p_start_date date,
  p_payment_day integer,
  p_description text
)
returns public.installment_plans
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_debt public.debts;
  v_plan public.installment_plans;
  v_monthly_amount numeric(12, 2);
begin
  if v_user_id is null or p_other_user_id is null or p_other_user_id = v_user_id then
    raise exception 'Wähle eine andere verknüpfte Person';
  end if;
  if p_total_amount is null or p_total_amount <= 0 or p_total_amount <> round(p_total_amount, 2)
     or p_initial_paid_amount is null or p_initial_paid_amount < 0
     or p_initial_paid_amount >= p_total_amount or p_initial_paid_amount <> round(p_initial_paid_amount, 2) then
    raise exception 'Die Restschuld muss positiv sein; gib gültige CHF-Beträge ein';
  end if;
  if p_model not in ('fixed_amount', 'fixed_term') or p_start_date is null
     or p_payment_day < 1 or p_payment_day > 31
     or char_length(coalesce(p_description, '')) > 240 then
    raise exception 'Ungültige Angaben zum Ratenplan';
  end if;
  if not exists (
    select 1 from public.friendships f
    where f.user_a = least(v_user_id, p_other_user_id)
      and f.user_b = greatest(v_user_id, p_other_user_id)
  ) then
    raise exception 'Ratenpläne können nur mit verknüpften Freunden erstellt werden';
  end if;

  if p_existing_debt_id is not null then
    select * into v_debt
      from public.debts
      where id = p_existing_debt_id
        and (debtor_id = v_user_id or creditor_id = v_user_id)
        and (debtor_id = p_other_user_id or creditor_id = p_other_user_id)
        and status = 'confirmed'
      for update;
    if not found then
      raise exception 'Wähle eine bestätigte, noch nicht bezahlte Schuld zwischen euch';
    end if;
    if v_debt.amount <> p_total_amount or v_debt.paid_amount <> p_initial_paid_amount then
      raise exception 'Betrag oder bisherige Zahlung der ausgewählten Schuld haben sich geändert';
    end if;
    if exists (
      select 1 from public.installment_plans
      where debt_id = v_debt.id and status in ('pending', 'active', 'paused')
    ) then
      raise exception 'Diese Schuld hat bereits einen Ratenplan';
    end if;
  else
    if p_direction not in ('owe', 'owed') then
      raise exception 'Ungültige Richtung der Schuld';
    end if;
    if p_direction = 'owe' then
      insert into public.debts (created_by, debtor_id, creditor_id, amount, paid_amount, currency, description, status)
        values (v_user_id, v_user_id, p_other_user_id, p_total_amount, 0, 'CHF', coalesce(p_description, ''), 'pending')
        returning * into v_debt;
    else
      insert into public.debts (created_by, debtor_id, creditor_id, amount, paid_amount, currency, description, status)
        values (v_user_id, p_other_user_id, v_user_id, p_total_amount, 0, 'CHF', coalesce(p_description, ''), 'pending')
        returning * into v_debt;
    end if;
  end if;

  if p_model = 'fixed_amount' then
    if p_monthly_amount is null or p_monthly_amount <= 0 or p_monthly_amount <> round(p_monthly_amount, 2) then
      raise exception 'Die monatliche Rate muss grösser als null sein und maximal zwei Nachkommastellen haben';
    end if;
    v_monthly_amount := p_monthly_amount;
    if p_duration_months is not null then
      raise exception 'Bei fester Monatsrate darf keine feste Laufzeit gesetzt sein';
    end if;
  else
    if p_duration_months is null or p_duration_months < 1 or p_duration_months > 1200 then
      raise exception 'Die Laufzeit muss zwischen 1 und 1200 Monaten liegen';
    end if;
    v_monthly_amount := ceil((p_total_amount - p_initial_paid_amount) * 100 / p_duration_months) / 100;
    if p_monthly_amount is not null then
      raise exception 'Bei fester Laufzeit wird die Monatsrate automatisch berechnet';
    end if;
  end if;

  insert into public.installment_plans (
    debt_id, created_by, model, status, initial_paid_amount, monthly_amount,
    duration_months, start_date, payment_day, description
  )
  values (
    v_debt.id, v_user_id, p_model, 'pending', p_initial_paid_amount, v_monthly_amount,
    case when p_model = 'fixed_term' then p_duration_months else null end,
    p_start_date, p_payment_day, coalesce(p_description, '')
  )
  returning * into v_plan;

  return v_plan;
end;
$$;

create or replace function public.respond_to_installment_plan(p_plan_id uuid, p_accept boolean)
returns public.installment_plans
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_plan public.installment_plans;
  v_debt public.debts;
begin
  select p.* into v_plan
    from public.installment_plans p
    join public.debts d on d.id = p.debt_id
    where p.id = p_plan_id
      and p.status = 'pending'
      and p.created_by <> auth.uid()
      and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
    for update of p;
  if not found then
    raise exception 'Ratenplan nicht gefunden oder keine Berechtigung zur Bestätigung';
  end if;

  select * into v_debt from public.debts where id = v_plan.debt_id for update;
  if not found then
    raise exception 'Zugehörige Schuld nicht gefunden';
  end if;

  if not p_accept then
    update public.installment_plans set status = 'rejected', updated_at = now() where id = p_plan_id returning * into v_plan;
    if v_debt.status = 'pending' and v_debt.created_by = v_plan.created_by then
      update public.debts set status = 'rejected', updated_at = now() where id = v_debt.id;
    end if;
    return v_plan;
  end if;

  if v_debt.status = 'pending' and v_debt.created_by = v_plan.created_by then
    update public.debts
      set paid_amount = v_plan.initial_paid_amount,
          status = case when v_plan.initial_paid_amount = amount then 'paid'::public.debt_status else 'confirmed'::public.debt_status end,
          updated_at = now()
      where id = v_debt.id
      returning * into v_debt;
    if v_plan.initial_paid_amount > 0 then
      insert into public.payments (
        debt_id, paid_by, amount, note, installment_plan_id, payment_type, actual_paid_on
      )
      values (
        v_debt.id, v_debt.debtor_id, v_plan.initial_paid_amount,
        'Bereits vor Planbestätigung bezahlt', v_plan.id, 'initial', current_date
      );
    end if;
  elsif v_debt.status <> 'confirmed' or v_debt.paid_amount <> v_plan.initial_paid_amount then
    raise exception 'Die Schuld hat sich seit der Planerstellung geändert; erstelle den Plan erneut';
  end if;

  update public.installment_plans
    set status = case when v_debt.paid_amount >= v_debt.amount then 'completed' else 'active' end,
        completion_reason = case when v_debt.paid_amount >= v_debt.amount then 'paid' else null end,
        updated_at = now()
    where id = p_plan_id
    returning * into v_plan;
  if v_plan.status = 'active' then
    perform public.rebuild_installment_schedule(v_plan.id, v_plan.start_date - 1);
    select * into v_plan from public.installment_plans where id = p_plan_id;
  end if;
  return v_plan;
end;
$$;

create or replace function public.request_installment_change(
  p_plan_id uuid,
  p_change_type text,
  p_monthly_amount numeric,
  p_duration_months integer
)
returns public.installment_change_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_plan public.installment_plans;
  v_request public.installment_change_requests;
begin
  select p.* into v_plan
    from public.installment_plans p
    join public.debts d on d.id = p.debt_id
    where p.id = p_plan_id
      and p.status in ('active', 'paused')
      and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
    for update of p;
  if not found then
    raise exception 'Aktiver Ratenplan nicht gefunden';
  end if;
  if p_change_type not in ('terms', 'pause', 'resume', 'finish') then
    raise exception 'Ungültige Änderung';
  end if;
  if exists (
    select 1 from public.installment_change_requests
    where plan_id = p_plan_id and status = 'pending'
  ) then
    raise exception 'Für diesen Ratenplan besteht bereits eine offene Änderungsanfrage';
  end if;
  if p_change_type = 'pause' and v_plan.status <> 'active'
     or p_change_type = 'resume' and v_plan.status <> 'paused' then
    raise exception 'Der Ratenplan hat diesen Status bereits';
  end if;
  if p_change_type = 'terms' then
    if v_plan.model = 'fixed_amount' and
       (p_monthly_amount is null or p_monthly_amount <= 0 or p_monthly_amount <> round(p_monthly_amount, 2)) then
      raise exception 'Gib eine gültige Monatsrate mit höchstens zwei Nachkommastellen ein';
    end if;
    if v_plan.model = 'fixed_term' and
       (p_duration_months is null or p_duration_months < 1 or p_duration_months > 1200) then
      raise exception 'Gib eine Laufzeit zwischen 1 und 1200 Monaten ein';
    end if;
  end if;

  insert into public.installment_change_requests (
    plan_id, requested_by, change_type, requested_monthly_amount, requested_duration_months
  )
  values (
    p_plan_id, auth.uid(), p_change_type,
    case when p_change_type = 'terms' and v_plan.model = 'fixed_amount' then p_monthly_amount else null end,
    case when p_change_type = 'terms' and v_plan.model = 'fixed_term' then p_duration_months else null end
  )
  returning * into v_request;
  return v_request;
end;
$$;

create or replace function public.respond_to_installment_change(p_request_id uuid, p_accept boolean)
returns public.installment_change_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request public.installment_change_requests;
  v_plan public.installment_plans;
  v_debt public.debts;
  v_monthly numeric(12, 2);
begin
  select r.* into v_request
    from public.installment_change_requests r
    join public.installment_plans p on p.id = r.plan_id
    join public.debts d on d.id = p.debt_id
    where r.id = p_request_id
      and r.status = 'pending'
      and r.requested_by <> auth.uid()
      and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
    for update of r;
  if not found then
    raise exception 'Änderungsanfrage nicht gefunden oder nicht von der anderen Person';
  end if;

  select * into v_plan from public.installment_plans where id = v_request.plan_id for update;
  select * into v_debt from public.debts where id = v_plan.debt_id for update;
  if not p_accept then
    update public.installment_change_requests
      set status = 'rejected', resolved_at = now()
      where id = p_request_id returning * into v_request;
    return v_request;
  end if;

  if v_request.change_type = 'pause' then
    update public.installment_plans set status = 'paused', updated_at = now() where id = v_plan.id;
  elsif v_request.change_type = 'resume' then
    update public.installment_plans set status = 'active', updated_at = now() where id = v_plan.id;
    perform public.rebuild_installment_schedule(v_plan.id, current_date);
  elsif v_request.change_type = 'finish' then
    update public.installment_plans
      set status = 'completed', completion_reason = 'finished', end_date = current_date, updated_at = now()
      where id = v_plan.id;
    update public.installment_schedule
      set status = 'superseded', updated_at = now()
      where plan_id = v_plan.id and status = 'planned';
  elsif v_request.change_type = 'terms' then
    if v_plan.model = 'fixed_amount' then
      v_monthly := v_request.requested_monthly_amount;
      update public.installment_plans
        set monthly_amount = v_monthly, updated_at = now()
        where id = v_plan.id;
    else
      v_monthly := ceil(greatest(0, v_debt.amount - v_debt.paid_amount) * 100 / v_request.requested_duration_months) / 100;
      update public.installment_plans
        set monthly_amount = v_monthly,
            duration_months = v_request.requested_duration_months,
            updated_at = now()
        where id = v_plan.id;
    end if;
    perform public.rebuild_installment_schedule(v_plan.id, current_date);
  end if;

  update public.installment_change_requests
    set status = 'accepted', resolved_at = now()
    where id = p_request_id returning * into v_request;
  return v_request;
end;
$$;

create or replace function public.record_installment_payment(
  p_plan_id uuid,
  p_amount numeric,
  p_actual_paid_on date,
  p_note text,
  p_schedule_id uuid,
  p_extra boolean
)
returns public.payments
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_plan public.installment_plans;
  v_debt public.debts;
  v_schedule public.installment_schedule;
  v_payment public.payments;
  v_new_paid numeric(12, 2);
  v_payment_type text;
begin
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2)
     or p_actual_paid_on is null or p_actual_paid_on > current_date
     or char_length(coalesce(p_note, '')) > 240 then
    raise exception 'Ungültiger Zahlungsbetrag, Zahlungstag oder Notiz';
  end if;

  select p.* into v_plan
    from public.installment_plans p
    join public.debts d on d.id = p.debt_id
    where p.id = p_plan_id
      and p.status in ('active', 'paused')
      and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
    for update of p;
  if not found then
    raise exception 'Aktiver Ratenplan nicht gefunden';
  end if;

  select * into v_debt from public.debts where id = v_plan.debt_id for update;
  if p_amount > v_debt.amount - v_debt.paid_amount then
    raise exception 'Zahlung ist höher als die Restschuld';
  end if;

  if p_schedule_id is not null then
    if p_extra then
      raise exception 'Eine Zahlung kann nicht gleichzeitig eine Rate und eine Sonderzahlung sein';
    end if;
    select * into v_schedule
      from public.installment_schedule
      where id = p_schedule_id and plan_id = p_plan_id and status = 'planned'
      for update;
    if not found or p_amount > v_schedule.amount - v_schedule.paid_amount then
      raise exception 'Rate nicht gefunden oder Zahlungsbetrag höher als der offene Ratenbetrag';
    end if;
    v_payment_type := 'scheduled';
  elsif p_extra then
    v_payment_type := 'extra';
  else
    raise exception 'Wähle eine geplante Rate oder bestätige die Zahlung als Sonderzahlung';
  end if;

  insert into public.payments (
    debt_id, paid_by, amount, note, installment_plan_id, installment_schedule_id, payment_type, actual_paid_on
  )
  values (
    v_debt.id, auth.uid(), p_amount, coalesce(p_note, ''),
    v_plan.id, p_schedule_id, v_payment_type, p_actual_paid_on
  )
  returning * into v_payment;

  v_new_paid := v_debt.paid_amount + p_amount;
  update public.debts
    set paid_amount = v_new_paid,
        status = case when v_new_paid = amount then 'paid'::public.debt_status else 'confirmed'::public.debt_status end,
        updated_at = now()
    where id = v_debt.id;

  if p_schedule_id is not null then
    update public.installment_schedule
      set paid_amount = paid_amount + p_amount,
          status = case when paid_amount + p_amount = amount then 'paid' else 'planned' end,
          updated_at = now()
      where id = p_schedule_id;
  end if;

  if v_new_paid >= v_debt.amount then
    update public.installment_plans
      set status = 'completed', completion_reason = 'paid', end_date = current_date, updated_at = now()
      where id = p_plan_id;
    update public.installment_schedule
      set status = 'superseded', updated_at = now()
      where plan_id = p_plan_id and status = 'planned';
  elsif p_extra then
    perform public.rebuild_installment_schedule(p_plan_id, current_date);
  end if;
  return v_payment;
end;
$$;

create or replace function public.void_installment_payment(p_payment_id uuid, p_reason text)
returns public.payments
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payment public.payments;
  v_plan public.installment_plans;
  v_debt public.debts;
begin
  if char_length(trim(coalesce(p_reason, ''))) < 1 or char_length(p_reason) > 240 then
    raise exception 'Gib einen Grund für die Korrektur an';
  end if;

  select pay.* into v_payment
    from public.payments pay
    join public.installment_plans plan on plan.id = pay.installment_plan_id
    join public.debts d on d.id = pay.debt_id
    where pay.id = p_payment_id
      and pay.voided_at is null
      and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
    for update of pay;
  if not found then
    raise exception 'Zahlung nicht gefunden oder bereits korrigiert';
  end if;

  select * into v_plan from public.installment_plans where id = v_payment.installment_plan_id for update;
  select * into v_debt from public.debts where id = v_payment.debt_id for update;
  if v_debt.paid_amount < v_payment.amount then
    raise exception 'Zahlung kann nicht korrigiert werden: Kontostand inkonsistent';
  end if;

  update public.payments
    set voided_at = now(), voided_by = auth.uid(), void_reason = trim(p_reason)
    where id = p_payment_id
    returning * into v_payment;

  update public.debts
    set paid_amount = paid_amount - v_payment.amount,
        status = 'confirmed',
        updated_at = now()
    where id = v_debt.id;

  if v_payment.installment_schedule_id is not null then
    update public.installment_schedule
      set paid_amount = greatest(0, paid_amount - v_payment.amount),
          status = case when greatest(0, paid_amount - v_payment.amount) = amount then 'paid' else 'planned' end,
          updated_at = now()
      where id = v_payment.installment_schedule_id;
  end if;

  if v_plan.status = 'completed' and v_plan.completion_reason = 'paid' then
    update public.installment_plans
      set status = 'active', completion_reason = null, updated_at = now()
      where id = v_plan.id
      returning * into v_plan;
  end if;
  if v_plan.status in ('active', 'paused') then
    perform public.rebuild_installment_schedule(v_plan.id, current_date);
  end if;
  return v_payment;
end;
$$;

create or replace function public.record_payment(p_debt_id uuid, p_amount numeric, p_note text default '')
returns public.payments
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_debt public.debts;
  v_plan_id uuid;
  v_payment public.payments;
  v_new_paid numeric(12, 2);
begin
  select id into v_plan_id
    from public.installment_plans
    where debt_id = p_debt_id and status in ('active', 'paused');
  if v_plan_id is not null then
    return public.record_installment_payment(v_plan_id, p_amount, current_date, p_note, null, true);
  end if;

  select * into v_debt
    from public.debts
    where id = p_debt_id
      and (debtor_id = auth.uid() or creditor_id = auth.uid())
    for update;
  if not found or v_debt.status <> 'confirmed' then
    raise exception 'Schuld nicht gefunden oder nicht bestätigt';
  end if;

  select id into v_plan_id
    from public.installment_plans
    where debt_id = p_debt_id and status in ('active', 'paused');
  if v_plan_id is not null then
    raise exception 'Die Schuld wurde gerade in einen Ratenplan umgewandelt; versuche die Zahlung erneut';
  end if;

  if p_amount is null or p_amount <= 0 or p_amount > v_debt.amount - v_debt.paid_amount then
    raise exception 'Ungültiger Zahlungsbetrag';
  end if;
  insert into public.payments (debt_id, paid_by, amount, note)
    values (p_debt_id, auth.uid(), p_amount, coalesce(p_note, ''))
    returning * into v_payment;
  v_new_paid := v_debt.paid_amount + p_amount;
  update public.debts
    set paid_amount = v_new_paid,
        status = case when v_new_paid = amount then 'paid'::public.debt_status else status end,
        updated_at = now()
    where id = p_debt_id;
  return v_payment;
end;
$$;

create or replace function public.respond_to_debt(p_debt_id uuid, p_accept boolean)
returns public.debts
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_debt public.debts;
begin
  update public.debts as debt
    set status = case when p_accept then 'confirmed'::public.debt_status else 'rejected'::public.debt_status end,
        updated_at = now()
    where debt.id = p_debt_id
      and debt.status = 'pending'
      and debt.created_by <> auth.uid()
      and (debt.debtor_id = auth.uid() or debt.creditor_id = auth.uid())
      and not exists (
        select 1 from public.installment_plans plan
        where plan.debt_id = debt.id and plan.status = 'pending'
      )
    returning debt.* into v_debt;
  if not found then
    raise exception 'Schuld nicht gefunden oder muss als Ratenplan bestätigt werden';
  end if;
  return v_debt;
end;
$$;

create or replace function public.update_pending_debt(
  p_debt_id uuid,
  p_amount numeric,
  p_description text,
  p_occurred_on date
)
returns public.debts
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_debt public.debts;
begin
  update public.debts as debt
    set amount = p_amount,
        description = coalesce(p_description, ''),
        occurred_on = p_occurred_on,
        updated_at = now()
    where debt.id = p_debt_id
      and debt.created_by = auth.uid()
      and debt.status = 'pending'
      and debt.paid_amount = 0
      and p_amount > 0
      and char_length(coalesce(p_description, '')) <= 240
      and p_occurred_on is not null
      and not exists (
        select 1 from public.installment_plans plan
        where plan.debt_id = debt.id and plan.status = 'pending'
      )
    returning debt.* into v_debt;
  if not found then
    raise exception 'Schuld kann nicht bearbeitet werden oder muss als Ratenplan verwaltet werden';
  end if;
  return v_debt;
end;
$$;

create or replace function public.delete_pending_debt(p_debt_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.debts as debt
    where debt.id = p_debt_id
      and debt.created_by = auth.uid()
      and debt.status = 'pending'
      and debt.paid_amount = 0
      and not exists (
        select 1 from public.installment_plans plan
        where plan.debt_id = debt.id and plan.status = 'pending'
      );
  if not found then
    raise exception 'Schuld kann nicht gelöscht werden; einen ausstehenden Ratenplan zuerst zurückziehen';
  end if;
end;
$$;

create or replace function public.cancel_installment_plan(p_plan_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.installment_plans
    where id = p_plan_id
      and created_by = auth.uid()
      and status = 'pending';
  if not found then
    raise exception 'Nur der Ersteller kann einen ausstehenden Ratenplan zurückziehen';
  end if;
end;
$$;

revoke all on function public.rebuild_installment_schedule(uuid, date) from public;
revoke all on function public.create_installment_plan(uuid, uuid, text, numeric, numeric, text, numeric, integer, date, integer, text) from public;
revoke all on function public.respond_to_installment_plan(uuid, boolean) from public;
revoke all on function public.request_installment_change(uuid, text, numeric, integer) from public;
revoke all on function public.respond_to_installment_change(uuid, boolean) from public;
revoke all on function public.record_installment_payment(uuid, numeric, date, text, uuid, boolean) from public;
revoke all on function public.void_installment_payment(uuid, text) from public;
revoke all on function public.record_payment(uuid, numeric, text) from public;
revoke all on function public.respond_to_debt(uuid, boolean) from public;
revoke all on function public.update_pending_debt(uuid, numeric, text, date) from public;
revoke all on function public.delete_pending_debt(uuid) from public;
revoke all on function public.cancel_installment_plan(uuid) from public;

grant execute on function public.create_installment_plan(uuid, uuid, text, numeric, numeric, text, numeric, integer, date, integer, text) to authenticated;
grant execute on function public.respond_to_installment_plan(uuid, boolean) to authenticated;
grant execute on function public.request_installment_change(uuid, text, numeric, integer) to authenticated;
grant execute on function public.respond_to_installment_change(uuid, boolean) to authenticated;
grant execute on function public.record_installment_payment(uuid, numeric, date, text, uuid, boolean) to authenticated;
grant execute on function public.void_installment_payment(uuid, text) to authenticated;
grant execute on function public.record_payment(uuid, numeric, text) to authenticated;
grant execute on function public.respond_to_debt(uuid, boolean) to authenticated;
grant execute on function public.update_pending_debt(uuid, numeric, text, date) to authenticated;
grant execute on function public.delete_pending_debt(uuid) to authenticated;
grant execute on function public.cancel_installment_plan(uuid) to authenticated;
