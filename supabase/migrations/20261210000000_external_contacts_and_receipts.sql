do $$
begin
  if to_regclass('public.installment_plans') is null then
    raise exception 'Führe zuerst supabase/migrations/20261209000000_installment_plans.sql aus';
  end if;
end;
$$;

alter table public.receipts
  add column merchant_name text not null default '' check (char_length(merchant_name) <= 120),
  add column purchased_on date,
  add column total_amount numeric(12, 2) check (total_amount is null or total_amount >= 0),
  add column debt_created boolean not null default false;

create table public.external_contacts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(trim(name)) between 1 and 120),
  description text not null default '' check (char_length(description) <= 240),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint external_contacts_owner_name_unique unique (owner_id, name)
);

create unique index external_contacts_normalized_name_idx
  on public.external_contacts (owner_id, lower(trim(name)));

create table public.private_external_debts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  contact_id uuid not null references public.external_contacts(id) on delete restrict,
  direction text not null check (direction in ('owe', 'owed')),
  amount numeric(12, 2) not null check (amount > 0),
  paid_amount numeric(12, 2) not null default 0 check (paid_amount >= 0 and paid_amount <= amount),
  currency text not null default 'CHF' check (currency = 'CHF'),
  description text not null default '' check (char_length(description) <= 240),
  occurred_on date not null default current_date,
  receipt_id uuid references public.receipts(id) on delete set null,
  status text not null default 'open' check (status in ('open', 'paid')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint private_external_debt_paid_status check (status <> 'paid' or paid_amount = amount)
);

create index private_external_debts_owner_created_idx
  on public.private_external_debts (owner_id, created_at desc);

create table public.external_installment_plans (
  id uuid primary key default gen_random_uuid(),
  debt_id uuid not null unique references public.private_external_debts(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  model text not null check (model in ('fixed_amount', 'fixed_term')),
  status text not null default 'active' check (status in ('active', 'paused', 'completed')),
  monthly_amount numeric(12, 2) not null check (monthly_amount > 0),
  duration_months integer check (duration_months between 1 and 1200),
  start_date date not null,
  payment_day integer not null check (payment_day between 1 and 31),
  end_date date,
  completion_reason text check (completion_reason in ('paid', 'finished')),
  description text not null default '' check (char_length(description) <= 240),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint external_installment_term_matches_model check (
    (model = 'fixed_amount' and duration_months is null)
    or (model = 'fixed_term' and duration_months is not null)
  )
);

create index external_installment_plans_owner_status_idx
  on public.external_installment_plans (owner_id, status, created_at desc);

create table public.external_installment_schedule (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.external_installment_plans(id) on delete cascade,
  due_on date not null,
  amount numeric(12, 2) not null check (amount > 0),
  paid_amount numeric(12, 2) not null default 0 check (paid_amount >= 0 and paid_amount <= amount),
  status text not null default 'planned' check (status in ('planned', 'paid', 'superseded')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index external_installment_schedule_plan_due_idx
  on public.external_installment_schedule (plan_id, due_on);

create table public.external_installment_payments (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.external_installment_plans(id) on delete cascade,
  schedule_id uuid references public.external_installment_schedule(id) on delete set null,
  owner_id uuid not null references auth.users(id) on delete cascade,
  amount numeric(12, 2) not null check (amount > 0),
  note text not null default '' check (char_length(note) <= 240),
  payment_type text not null check (payment_type in ('initial', 'scheduled', 'extra')),
  actual_paid_on date not null,
  voided_at timestamptz,
  voided_by uuid references auth.users(id) on delete set null,
  void_reason text check (char_length(void_reason) <= 240),
  created_at timestamptz not null default now()
);

create index external_installment_payments_plan_date_idx
  on public.external_installment_payments (plan_id, actual_paid_on desc);

create table public.receipt_items (
  id uuid primary key default gen_random_uuid(),
  receipt_id uuid not null references public.receipts(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  sort_order integer not null check (sort_order >= 0),
  product_name text not null check (char_length(trim(product_name)) between 1 and 140),
  item_kind text not null check (item_kind in ('product', 'discount', 'review')),
  quantity numeric(12, 3) not null default 1 check (quantity > 0),
  unit_price_cents bigint check (unit_price_cents is null or unit_price_cents >= 0),
  line_total_cents bigint,
  selected boolean not null default false,
  share_basis_points integer check (share_basis_points between 0 and 10000),
  share_amount_cents bigint,
  created_at timestamptz not null default now(),
  unique (receipt_id, sort_order)
);

create index receipt_items_receipt_order_idx on public.receipt_items (receipt_id, sort_order);

alter table public.external_contacts enable row level security;
alter table public.private_external_debts enable row level security;
alter table public.external_installment_plans enable row level security;
alter table public.external_installment_schedule enable row level security;
alter table public.external_installment_payments enable row level security;
alter table public.receipt_items enable row level security;

create policy "Owners can view their external contacts"
  on public.external_contacts for select to authenticated
  using (owner_id = auth.uid());

create policy "Owners can view their private external debts"
  on public.private_external_debts for select to authenticated
  using (owner_id = auth.uid());

create policy "Owners can view their external installment plans"
  on public.external_installment_plans for select to authenticated
  using (owner_id = auth.uid());

create policy "Owners can view their external installment schedules"
  on public.external_installment_schedule for select to authenticated
  using (exists (
    select 1 from public.external_installment_plans p
    where p.id = external_installment_schedule.plan_id and p.owner_id = auth.uid()
  ));

create policy "Owners can view their external installment payments"
  on public.external_installment_payments for select to authenticated
  using (owner_id = auth.uid());

create policy "Owners and shared participants can view receipt items"
  on public.receipt_items for select to authenticated
  using (
    owner_id = auth.uid()
    or exists (
      select 1 from public.debts d
      where d.receipt_id = receipt_items.receipt_id
        and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
    )
  );

grant select on public.external_contacts, public.private_external_debts,
  public.external_installment_plans, public.external_installment_schedule,
  public.external_installment_payments, public.receipt_items to authenticated;
revoke all on public.external_contacts, public.private_external_debts,
  public.external_installment_plans, public.external_installment_schedule,
  public.external_installment_payments, public.receipt_items from anon;

do $$
begin
  begin
    alter publication supabase_realtime add table public.private_external_debts;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.external_installment_plans;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.external_installment_schedule;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.external_installment_payments;
  exception when duplicate_object then null;
  end;
end;
$$;

create or replace function public.resolve_external_contact(
  p_contact_id uuid,
  p_name text,
  p_description text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_contact_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Bitte melde dich erneut an';
  end if;
  if p_contact_id is not null then
    select id into v_contact_id
      from public.external_contacts
      where id = p_contact_id and owner_id = auth.uid();
    if not found then
      raise exception 'Externer Kontakt nicht gefunden';
    end if;
    return v_contact_id;
  end if;
  if p_name is null or char_length(trim(p_name)) not between 1 and 120
     or char_length(coalesce(p_description, '')) > 240 then
    raise exception 'Gib einen gültigen Namen und eine kurze Beschreibung ein';
  end if;

  select id into v_contact_id
    from public.external_contacts
    where owner_id = auth.uid() and lower(trim(name)) = lower(trim(p_name));
  if found then
    return v_contact_id;
  end if;

  begin
    insert into public.external_contacts (owner_id, name, description)
      values (auth.uid(), trim(p_name), coalesce(p_description, ''))
      returning id into v_contact_id;
  exception when unique_violation then
    select id into v_contact_id
      from public.external_contacts
      where owner_id = auth.uid() and lower(trim(name)) = lower(trim(p_name));
  end;
  return v_contact_id;
end;
$$;

create or replace function public.save_receipt_items(p_receipt_id uuid, p_items jsonb)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item jsonb;
  v_name text;
  v_kind text;
  v_quantity numeric(12, 3);
  v_unit_price bigint;
  v_line_total bigint;
  v_selected boolean;
  v_share_basis_points integer;
  v_share_amount bigint;
  v_expected_share bigint;
  v_total bigint := 0;
  v_position integer := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 500 then
    raise exception 'Der Beleg muss 1 bis 500 Positionen enthalten';
  end if;
  if not exists (
    select 1 from public.receipts
    where id = p_receipt_id and owner_id = auth.uid()
  ) then
    raise exception 'Beleg nicht gefunden oder gehört nicht zu diesem Konto';
  end if;

  for v_item in select value from jsonb_array_elements(p_items) as rows(value) loop
    v_name := trim(coalesce(v_item ->> 'description', ''));
    v_kind := coalesce(v_item ->> 'kind', 'review');
    v_quantity := coalesce(nullif(v_item ->> 'quantity', '')::numeric, 1);
    v_unit_price := nullif(v_item ->> 'unitPriceCents', '')::bigint;
    v_line_total := nullif(v_item ->> 'amountCents', '')::bigint;
    v_selected := coalesce((v_item ->> 'selected')::boolean, false);
    v_share_basis_points := nullif(v_item ->> 'shareBasisPoints', '')::integer;
    v_share_amount := nullif(v_item ->> 'shareAmountCents', '')::bigint;

    if char_length(v_name) not between 1 and 140 or v_kind not in ('product', 'discount', 'review')
       or v_quantity <= 0 or (v_unit_price is not null and v_unit_price < 0) then
      raise exception 'Eine Belegposition enthält ungültige Angaben';
    end if;
    if v_selected then
      if v_line_total is null or v_share_basis_points is null
         or v_share_basis_points < 0 or v_share_basis_points > 10000 then
        raise exception 'Ausgewählte Positionen benötigen einen gültigen Betrag und Anteil';
      end if;
      v_expected_share := round(v_line_total::numeric * v_share_basis_points / 10000)::bigint;
      if v_share_amount is distinct from v_expected_share then
        raise exception 'Der berechnete Anteil einer Belegposition stimmt nicht überein';
      end if;
      v_total := v_total + v_share_amount;
    else
      v_share_amount := 0;
    end if;

    insert into public.receipt_items (
      receipt_id, owner_id, sort_order, product_name, item_kind, quantity,
      unit_price_cents, line_total_cents, selected, share_basis_points, share_amount_cents
    )
    values (
      p_receipt_id, auth.uid(), v_position, v_name, v_kind, v_quantity,
      v_unit_price, v_line_total, v_selected, v_share_basis_points, v_share_amount
    );
    v_position := v_position + 1;
  end loop;
  return v_total;
end;
$$;

create or replace function public.create_shared_receipt_debt(
  p_receipt_id uuid,
  p_other_user_id uuid,
  p_direction text,
  p_description text,
  p_occurred_on date,
  p_items jsonb
)
returns public.debts
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_total_cents bigint;
  v_debt public.debts;
begin
  if v_user_id is null or p_other_user_id is null or p_other_user_id = v_user_id
     or p_direction is null or p_direction not in ('owe', 'owed') or p_occurred_on is null
     or char_length(coalesce(p_description, '')) > 240 then
    raise exception 'Ungültige Angaben zur Schuld';
  end if;
  if not exists (
    select 1 from public.friendships f
    where f.user_a = least(v_user_id, p_other_user_id)
      and f.user_b = greatest(v_user_id, p_other_user_id)
  ) then
    raise exception 'Wähle eine verknüpfte DebtTracker-Person';
  end if;
  perform 1 from public.receipts
    where id = p_receipt_id and owner_id = v_user_id and debt_created = false
    for update;
  if not found then
    raise exception 'Beleg wurde bereits einer Schuld zugeordnet oder gehört nicht zu diesem Konto';
  end if;

  v_total_cents := public.save_receipt_items(p_receipt_id, p_items);
  if v_total_cents <= 0 then
    raise exception 'Der ausgewählte Anteil muss grösser als CHF 0.00 sein';
  end if;
  insert into public.debts (
    created_by, debtor_id, creditor_id, amount, paid_amount, currency,
    description, status, occurred_on, receipt_id
  )
  values (
    v_user_id,
    case when p_direction = 'owe' then v_user_id else p_other_user_id end,
    case when p_direction = 'owe' then p_other_user_id else v_user_id end,
    v_total_cents::numeric / 100, 0, 'CHF',
    coalesce(p_description, ''), 'pending', p_occurred_on, p_receipt_id
  )
  returning * into v_debt;
  update public.receipts set debt_created = true where id = p_receipt_id;
  return v_debt;
end;
$$;

create or replace function public.create_private_receipt_debt(
  p_receipt_id uuid,
  p_contact_id uuid,
  p_contact_name text,
  p_contact_description text,
  p_direction text,
  p_description text,
  p_occurred_on date,
  p_items jsonb
)
returns public.private_external_debts
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_contact_id uuid;
  v_total_cents bigint;
  v_debt public.private_external_debts;
begin
  if v_user_id is null or p_direction is null or p_direction not in ('owe', 'owed') or p_occurred_on is null
     or char_length(coalesce(p_description, '')) > 240 then
    raise exception 'Ungültige Angaben zur privaten Schuld';
  end if;
  perform 1 from public.receipts
    where id = p_receipt_id and owner_id = v_user_id and debt_created = false
    for update;
  if not found then
    raise exception 'Beleg wurde bereits einer Schuld zugeordnet oder gehört nicht zu diesem Konto';
  end if;
  v_contact_id := public.resolve_external_contact(p_contact_id, p_contact_name, p_contact_description);
  v_total_cents := public.save_receipt_items(p_receipt_id, p_items);
  if v_total_cents <= 0 then
    raise exception 'Der ausgewählte Anteil muss grösser als CHF 0.00 sein';
  end if;
  insert into public.private_external_debts (
    owner_id, contact_id, direction, amount, paid_amount, description, occurred_on, receipt_id
  )
  values (
    v_user_id, v_contact_id, p_direction, v_total_cents::numeric / 100, 0,
    coalesce(p_description, ''), p_occurred_on, p_receipt_id
  )
  returning * into v_debt;
  update public.receipts set debt_created = true where id = p_receipt_id;
  return v_debt;
end;
$$;

create or replace function public.rebuild_external_installment_schedule(
  p_plan_id uuid,
  p_after_date date,
  p_keep_schedule_id uuid default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_plan public.external_installment_plans;
  v_debt public.private_external_debts;
  v_keep public.external_installment_schedule;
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
  select * into v_plan
    from public.external_installment_plans
    where id = p_plan_id and owner_id = auth.uid()
    for update;
  if not found then raise exception 'Ratenplan nicht gefunden'; end if;
  select * into v_debt
    from public.private_external_debts
    where id = v_plan.debt_id and owner_id = auth.uid()
    for update;
  if not found then raise exception 'Zugehörige Schuld nicht gefunden'; end if;
  if p_after_date is null then raise exception 'Ein gültiges Datum ist erforderlich'; end if;

  if p_keep_schedule_id is not null then
    select * into v_keep
      from public.external_installment_schedule
      where id = p_keep_schedule_id and plan_id = p_plan_id and status = 'planned'
      for update;
    if not found then raise exception 'Die teilweise bezahlte Rate wurde nicht gefunden'; end if;
  end if;
  update public.external_installment_schedule
    set status = 'superseded', updated_at = now()
    where plan_id = p_plan_id and status = 'planned'
      and (p_keep_schedule_id is null or id <> p_keep_schedule_id);

  v_remaining := greatest(0, v_debt.amount - v_debt.paid_amount);
  v_to_schedule := v_remaining;
  if p_keep_schedule_id is not null then
    v_to_schedule := greatest(0, v_remaining - (v_keep.amount - v_keep.paid_amount));
    v_anchor := greatest(v_keep.due_on, p_after_date);
    v_last_due := v_keep.due_on;
  else
    select greatest(coalesce(max(due_on), p_after_date), p_after_date)
      into v_anchor
      from public.external_installment_schedule
      where plan_id = p_plan_id and status = 'paid';
  end if;

  if v_remaining = 0 then
    update public.external_installment_plans
      set end_date = coalesce(v_last_due, p_after_date), updated_at = now()
      where id = p_plan_id;
    return;
  end if;

  if v_to_schedule > 0 then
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
      insert into public.external_installment_schedule (plan_id, due_on, amount)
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
  end if;
  update public.external_installment_plans
    set end_date = v_last_due, updated_at = now()
    where id = p_plan_id;
end;
$$;

create or replace function public.create_external_installment_plan(
  p_existing_debt_id uuid,
  p_contact_id uuid,
  p_contact_name text,
  p_contact_description text,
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
returns public.external_installment_plans
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_contact_id uuid;
  v_debt public.private_external_debts;
  v_plan public.external_installment_plans;
  v_remaining numeric(12, 2);
  v_monthly numeric(12, 2);
begin
  if v_user_id is null or p_direction is null or p_direction not in ('owe', 'owed')
     or p_model is null
     or p_total_amount is null or p_total_amount <= 0 or p_total_amount <> round(p_total_amount, 2)
     or p_initial_paid_amount is null or p_initial_paid_amount < 0
     or p_initial_paid_amount >= p_total_amount or p_initial_paid_amount <> round(p_initial_paid_amount, 2)
     or p_start_date is null or p_payment_day is null or p_payment_day not between 1 and 31
     or p_model not in ('fixed_amount', 'fixed_term')
     or char_length(coalesce(p_description, '')) > 240 then
    raise exception 'Ungültige Angaben zum Ratenplan';
  end if;
  if p_model = 'fixed_amount' and (p_monthly_amount is null or p_monthly_amount <= 0
      or p_monthly_amount <> round(p_monthly_amount, 2) or p_duration_months is not null) then
    raise exception 'Gib eine gültige Monatsrate ein';
  end if;
  if p_model = 'fixed_term' and (p_duration_months is null or p_duration_months not between 1 and 1200
      or p_monthly_amount is not null) then
    raise exception 'Gib eine Laufzeit zwischen 1 und 1200 Monaten ein';
  end if;
  if p_existing_debt_id is not null then
    select * into v_debt from public.private_external_debts
      where id = p_existing_debt_id and owner_id = v_user_id and status = 'open'
      for update;
    if not found or v_debt.amount <> p_total_amount
       or v_debt.paid_amount <> p_initial_paid_amount or v_debt.direction <> p_direction then
      raise exception 'Die ausgewählte private Schuld hat sich geändert oder passt nicht zu den Angaben';
    end if;
    if exists (select 1 from public.external_installment_plans where debt_id = v_debt.id) then
      raise exception 'Diese private Schuld hat bereits einen Ratenplan';
    end if;
    v_contact_id := v_debt.contact_id;
  else
    v_contact_id := public.resolve_external_contact(p_contact_id, p_contact_name, p_contact_description);
  end if;
  v_remaining := p_total_amount - p_initial_paid_amount;
  if p_model = 'fixed_term' then
    v_monthly := ceil(v_remaining * 100 / p_duration_months) / 100;
  else
    v_monthly := p_monthly_amount;
  end if;

  if p_existing_debt_id is null then
    insert into public.private_external_debts (
      owner_id, contact_id, direction, amount, paid_amount, description, occurred_on, status
    )
    values (
      v_user_id, v_contact_id, p_direction, p_total_amount, p_initial_paid_amount,
      coalesce(p_description, ''), p_start_date, 'open'
    )
    returning * into v_debt;
  end if;

  insert into public.external_installment_plans (
    debt_id, owner_id, model, monthly_amount, duration_months, start_date,
    payment_day, description
  )
  values (
    v_debt.id, v_user_id, p_model, v_monthly, p_duration_months,
    p_start_date, p_payment_day, coalesce(p_description, '')
  )
  returning * into v_plan;

  if p_initial_paid_amount > 0 then
    insert into public.external_installment_payments (
      plan_id, owner_id, amount, note, payment_type, actual_paid_on
    )
    values (v_plan.id, v_user_id, p_initial_paid_amount, 'Bereits bezahlt bei Erstellung', 'initial', p_start_date);
  end if;
  perform public.rebuild_external_installment_schedule(v_plan.id, p_start_date - 1);
  select * into v_plan from public.external_installment_plans where id = v_plan.id;
  return v_plan;
end;
$$;

create or replace function public.record_external_installment_payment(
  p_plan_id uuid,
  p_amount numeric,
  p_actual_paid_on date,
  p_note text,
  p_schedule_id uuid,
  p_extra boolean
)
returns public.external_installment_payments
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_plan public.external_installment_plans;
  v_debt public.private_external_debts;
  v_schedule public.external_installment_schedule;
  v_payment public.external_installment_payments;
  v_new_schedule_paid numeric(12, 2);
begin
  if v_user_id is null or p_amount is null or p_amount <= 0
     or p_amount <> round(p_amount, 2) or p_actual_paid_on is null
     or p_actual_paid_on > current_date or char_length(coalesce(p_note, '')) > 240 then
    raise exception 'Ungültige Zahlungsangaben';
  end if;
  select * into v_plan from public.external_installment_plans
    where id = p_plan_id and owner_id = v_user_id and status = 'active' for update;
  if not found then raise exception 'Aktiver Ratenplan nicht gefunden'; end if;
  select * into v_debt from public.private_external_debts
    where id = v_plan.debt_id and owner_id = v_user_id for update;
  if not found or p_amount > v_debt.amount - v_debt.paid_amount then
    raise exception 'Zahlung übersteigt die offene Restschuld';
  end if;

  if p_extra then
    if p_schedule_id is not null then raise exception 'Sonderzahlungen dürfen keiner geplanten Rate zugeordnet sein'; end if;
    insert into public.external_installment_payments (
      plan_id, owner_id, amount, note, payment_type, actual_paid_on
    )
    values (p_plan_id, v_user_id, p_amount, coalesce(p_note, ''), 'extra', p_actual_paid_on)
    returning * into v_payment;
  else
    if p_schedule_id is null then raise exception 'Wähle die zugehörige geplante Rate'; end if;
    select * into v_schedule from public.external_installment_schedule
      where id = p_schedule_id and plan_id = p_plan_id and status = 'planned' for update;
    if not found or p_amount > v_schedule.amount - v_schedule.paid_amount then
      raise exception 'Zahlung übersteigt den noch offenen Betrag dieser Rate';
    end if;
    v_new_schedule_paid := v_schedule.paid_amount + p_amount;
    update public.external_installment_schedule
      set paid_amount = v_new_schedule_paid,
          status = case when v_new_schedule_paid = v_schedule.amount then 'paid' else 'planned' end,
          updated_at = now()
      where id = p_schedule_id;
    insert into public.external_installment_payments (
      plan_id, schedule_id, owner_id, amount, note, payment_type, actual_paid_on
    )
    values (p_plan_id, p_schedule_id, v_user_id, p_amount, coalesce(p_note, ''), 'scheduled', p_actual_paid_on)
    returning * into v_payment;
  end if;

  update public.private_external_debts
    set paid_amount = paid_amount + p_amount,
        status = case when paid_amount + p_amount = amount then 'paid' else 'open' end,
        updated_at = now()
    where id = v_debt.id
    returning * into v_debt;

  if v_debt.status = 'paid' then
    update public.external_installment_plans
      set status = 'completed', completion_reason = 'paid', end_date = p_actual_paid_on, updated_at = now()
      where id = p_plan_id;
    update public.external_installment_schedule
      set status = 'superseded', updated_at = now()
      where plan_id = p_plan_id and status = 'planned';
  else
    perform public.rebuild_external_installment_schedule(
      p_plan_id, p_actual_paid_on,
      case when not p_extra and v_new_schedule_paid < v_schedule.amount then p_schedule_id else null end
    );
  end if;
  return v_payment;
end;
$$;

create or replace function public.void_external_installment_payment(p_payment_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payment public.external_installment_payments;
  v_plan public.external_installment_plans;
  v_debt public.private_external_debts;
  v_paid numeric(12, 2);
  v_schedule_paid numeric(12, 2);
begin
  if auth.uid() is null or char_length(trim(coalesce(p_reason, ''))) not between 1 and 240 then
    raise exception 'Gib einen Korrekturgrund ein';
  end if;
  select * into v_payment from public.external_installment_payments
    where id = p_payment_id and owner_id = auth.uid() and voided_at is null for update;
  if not found then raise exception 'Zahlung nicht gefunden oder bereits korrigiert'; end if;
  select * into v_plan from public.external_installment_plans
    where id = v_payment.plan_id and owner_id = auth.uid() for update;
  select * into v_debt from public.private_external_debts
    where id = (select debt_id from public.external_installment_plans where id = v_plan.id)
      and owner_id = auth.uid() for update;

  update public.external_installment_payments
    set voided_at = now(), voided_by = auth.uid(), void_reason = trim(p_reason)
    where id = p_payment_id;
  select coalesce(sum(amount), 0) into v_paid from public.external_installment_payments
    where plan_id = v_plan.id and voided_at is null;
  update public.private_external_debts
    set paid_amount = least(amount, v_paid),
        status = case when least(amount, v_paid) = amount then 'paid' else 'open' end,
        updated_at = now()
    where id = v_debt.id
    returning * into v_debt;

  if v_payment.schedule_id is not null then
    select coalesce(sum(amount), 0) into v_schedule_paid from public.external_installment_payments
      where schedule_id = v_payment.schedule_id and voided_at is null;
    update public.external_installment_schedule
      set paid_amount = least(amount, v_schedule_paid),
          status = case when least(amount, v_schedule_paid) = amount then 'paid' else 'planned' end,
          updated_at = now()
      where id = v_payment.schedule_id and status <> 'superseded';
  end if;
  if v_debt.status = 'paid' then
    update public.external_installment_plans
      set status = 'completed', completion_reason = 'paid', updated_at = now()
      where id = v_plan.id;
    update public.external_installment_schedule
      set status = 'superseded', updated_at = now()
      where plan_id = v_plan.id and status = 'planned';
  elsif v_plan.completion_reason = 'paid' then
    update public.external_installment_plans
      set status = 'active', completion_reason = null, updated_at = now()
      where id = v_plan.id;
    perform public.rebuild_external_installment_schedule(v_plan.id, current_date);
  elsif v_plan.status = 'active' then
    perform public.rebuild_external_installment_schedule(v_plan.id, current_date);
  end if;
end;
$$;

create or replace function public.update_external_installment_plan(
  p_plan_id uuid,
  p_action text,
  p_monthly_amount numeric,
  p_duration_months integer
)
returns public.external_installment_plans
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_plan public.external_installment_plans;
  v_debt public.private_external_debts;
  v_monthly numeric(12, 2);
begin
  select * into v_plan from public.external_installment_plans
    where id = p_plan_id and owner_id = auth.uid() for update;
  if not found then raise exception 'Ratenplan nicht gefunden'; end if;
  select * into v_debt from public.private_external_debts
    where id = v_plan.debt_id and owner_id = auth.uid() for update;
  if not found then raise exception 'Zugehörige Schuld nicht gefunden'; end if;

  if p_action = 'pause' then
    if v_plan.status <> 'active' then raise exception 'Nur aktive Ratenpläne können pausiert werden'; end if;
    update public.external_installment_plans set status = 'paused', updated_at = now()
      where id = p_plan_id returning * into v_plan;
  elsif p_action = 'resume' then
    if v_plan.status <> 'paused' then raise exception 'Dieser Ratenplan ist nicht pausiert'; end if;
    update public.external_installment_plans set status = 'active', updated_at = now()
      where id = p_plan_id returning * into v_plan;
    perform public.rebuild_external_installment_schedule(p_plan_id, current_date);
    select * into v_plan from public.external_installment_plans where id = p_plan_id;
  elsif p_action = 'finish' then
    if v_plan.status not in ('active', 'paused') then raise exception 'Ratenplan kann nicht abgeschlossen werden'; end if;
    update public.external_installment_plans
      set status = 'completed', completion_reason = 'finished', end_date = current_date, updated_at = now()
      where id = p_plan_id returning * into v_plan;
    update public.external_installment_schedule
      set status = 'superseded', updated_at = now()
      where plan_id = p_plan_id and status = 'planned';
  elsif p_action = 'terms' then
    if v_plan.status <> 'active' or v_debt.amount <= v_debt.paid_amount then
      raise exception 'Nur aktive Ratenpläne mit offener Restschuld können angepasst werden';
    end if;
    if v_plan.model = 'fixed_amount' then
      if p_monthly_amount is null or p_monthly_amount <= 0 or p_monthly_amount <> round(p_monthly_amount, 2)
         or p_duration_months is not null then
        raise exception 'Gib eine gültige Monatsrate ein';
      end if;
      v_monthly := p_monthly_amount;
    else
      if p_duration_months not between 1 and 1200 or p_monthly_amount is not null then
        raise exception 'Gib eine Laufzeit zwischen 1 und 1200 Monaten ein';
      end if;
      v_monthly := ceil((v_debt.amount - v_debt.paid_amount) * 100 / p_duration_months) / 100;
    end if;
    update public.external_installment_plans
      set monthly_amount = v_monthly, duration_months = p_duration_months, updated_at = now()
      where id = p_plan_id returning * into v_plan;
    perform public.rebuild_external_installment_schedule(p_plan_id, current_date);
    select * into v_plan from public.external_installment_plans where id = p_plan_id;
  else
    raise exception 'Unbekannte Ratenplan-Aktion';
  end if;
  return v_plan;
end;
$$;

revoke all on function public.resolve_external_contact(uuid, text, text) from public, anon, authenticated;
revoke all on function public.save_receipt_items(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.rebuild_external_installment_schedule(uuid, date, uuid) from public, anon, authenticated;
revoke all on function public.create_shared_receipt_debt(uuid, uuid, text, text, date, jsonb) from public, anon, authenticated;
revoke all on function public.create_private_receipt_debt(uuid, uuid, text, text, text, text, date, jsonb) from public, anon, authenticated;
revoke all on function public.create_external_installment_plan(uuid, uuid, text, text, text, numeric, numeric, text, numeric, integer, date, integer, text) from public, anon, authenticated;
revoke all on function public.record_external_installment_payment(uuid, numeric, date, text, uuid, boolean) from public, anon, authenticated;
revoke all on function public.void_external_installment_payment(uuid, text) from public, anon, authenticated;
revoke all on function public.update_external_installment_plan(uuid, text, numeric, integer) from public, anon, authenticated;

grant execute on function public.create_shared_receipt_debt(uuid, uuid, text, text, date, jsonb) to authenticated;
grant execute on function public.create_private_receipt_debt(uuid, uuid, text, text, text, text, date, jsonb) to authenticated;
grant execute on function public.create_external_installment_plan(uuid, uuid, text, text, text, numeric, numeric, text, numeric, integer, date, integer, text) to authenticated;
grant execute on function public.record_external_installment_payment(uuid, numeric, date, text, uuid, boolean) to authenticated;
grant execute on function public.void_external_installment_payment(uuid, text) to authenticated;
grant execute on function public.update_external_installment_plan(uuid, text, numeric, integer) to authenticated;

