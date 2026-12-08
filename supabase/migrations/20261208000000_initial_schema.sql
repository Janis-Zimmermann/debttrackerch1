create extension if not exists pgcrypto;

create type public.debt_status as enum ('pending', 'confirmed', 'rejected', 'paid');
create type public.invitation_status as enum ('pending', 'accepted', 'expired', 'revoked');

create table public.debts (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null references auth.users(id) on delete cascade,
  debtor_id uuid not null references auth.users(id) on delete cascade,
  creditor_id uuid not null references auth.users(id) on delete cascade,
  amount numeric(12, 2) not null check (amount > 0),
  paid_amount numeric(12, 2) not null default 0 check (paid_amount >= 0),
  currency text not null default 'CHF' check (currency = 'CHF'),
  description text not null default '' check (char_length(description) <= 240),
  status public.debt_status not null default 'pending',
  occurred_on date not null default current_date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint debts_distinct_participants check (debtor_id <> creditor_id),
  constraint debts_creator_is_participant check (created_by = debtor_id or created_by = creditor_id),
  constraint debts_paid_amount_lte_amount check (paid_amount <= amount),
  constraint debts_fully_paid_status check (status <> 'paid' or paid_amount = amount)
);

create index debts_debtor_created_idx on public.debts (debtor_id, created_at desc);
create index debts_creditor_created_idx on public.debts (creditor_id, created_at desc);

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '' check (char_length(display_name) <= 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function public.create_profile_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name)
    values (
      new.id,
      left(coalesce(new.raw_user_meta_data ->> 'display_name', split_part(coalesce(new.email, ''), '@', 1)), 80)
    );
  return new;
end;
$$;

create trigger on_auth_user_created_profile
  after insert on auth.users
  for each row execute function public.create_profile_for_new_user();

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  debt_id uuid not null references public.debts(id) on delete cascade,
  paid_by uuid not null references auth.users(id) on delete cascade,
  amount numeric(12, 2) not null check (amount > 0),
  note text not null default '' check (char_length(note) <= 240),
  created_at timestamptz not null default now()
);

create index payments_debt_created_idx on public.payments (debt_id, created_at);

create table public.friend_invitations (
  id uuid primary key default gen_random_uuid(),
  inviter_id uuid not null references auth.users(id) on delete cascade,
  invitee_email text not null,
  token_hash text not null unique,
  status public.invitation_status not null default 'pending',
  expires_at timestamptz not null default now() + interval '7 days',
  created_at timestamptz not null default now()
);

create index friend_invitations_inviter_idx on public.friend_invitations (inviter_id, created_at desc);
create index friend_invitations_email_idx on public.friend_invitations (lower(invitee_email), created_at desc);

create table public.friendships (
  user_a uuid not null references auth.users(id) on delete cascade,
  user_b uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_a, user_b),
  constraint friendships_ordered check (user_a < user_b)
);

create table public.receipts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  storage_path text not null unique,
  extracted_text text not null default '',
  created_at timestamptz not null default now()
);

alter table public.debts
  add column receipt_id uuid references public.receipts(id) on delete set null;

do $$
begin
  alter publication supabase_realtime add table public.debts;
  alter publication supabase_realtime add table public.friendships;
  alter publication supabase_realtime add table public.friend_invitations;
exception
  when duplicate_object then null;
end;
$$;

alter table public.debts enable row level security;
alter table public.payments enable row level security;
alter table public.friend_invitations enable row level security;
alter table public.friendships enable row level security;
alter table public.receipts enable row level security;
alter table public.profiles enable row level security;

create policy "Participants can view their debts"
  on public.debts for select to authenticated
  using (auth.uid() = debtor_id or auth.uid() = creditor_id);

create policy "Participants can create a pending debt"
  on public.debts for insert to authenticated
  with check (
    auth.uid() = created_by
    and (auth.uid() = debtor_id or auth.uid() = creditor_id)
    and status = 'pending'
    and paid_amount = 0
    and exists (
      select 1 from public.friendships f
      where (f.user_a = least(auth.uid(), debtor_id) and f.user_b = greatest(auth.uid(), debtor_id))
         or (f.user_a = least(auth.uid(), creditor_id) and f.user_b = greatest(auth.uid(), creditor_id))
    )
    and (
      receipt_id is null
      or exists (
        select 1 from public.receipts r
        where r.id = receipt_id and r.owner_id = auth.uid()
      )
    )
  );

create policy "Users can view their own and friends profiles"
  on public.profiles for select to authenticated
  using (
    id = auth.uid()
    or exists (
      select 1 from public.friendships f
      where (f.user_a = auth.uid() and f.user_b = id)
         or (f.user_b = auth.uid() and f.user_a = id)
    )
  );

create policy "Users can update their own profile"
  on public.profiles for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

create policy "Participants can view payments"
  on public.payments for select to authenticated
  using (exists (
    select 1 from public.debts d
    where d.id = debt_id and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
  ));

create policy "Users can view invitations they sent or received"
  on public.friend_invitations for select to authenticated
  using (
    inviter_id = auth.uid()
    or lower(invitee_email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );

create policy "Users can view their friendships"
  on public.friendships for select to authenticated
  using (user_a = auth.uid() or user_b = auth.uid());

create policy "Users can view their own receipts"
  on public.receipts for select to authenticated
  using (
    owner_id = auth.uid()
    or exists (
      select 1 from public.debts d
      where d.receipt_id = receipts.id
        and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
    )
  );

create policy "Users can add their own receipt metadata"
  on public.receipts for insert to authenticated
  with check (owner_id = auth.uid() and storage_path like auth.uid()::text || '/%');

create policy "Users can delete their own receipt metadata"
  on public.receipts for delete to authenticated
  using (owner_id = auth.uid());

create or replace function public.respond_to_debt(p_debt_id uuid, p_accept boolean)
returns public.debts
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_debt public.debts;
begin
  update public.debts
    set status = case when p_accept then 'confirmed'::public.debt_status else 'rejected'::public.debt_status end,
        updated_at = now()
    where id = p_debt_id
      and status = 'pending'
      and created_by <> auth.uid()
      and (debtor_id = auth.uid() or creditor_id = auth.uid())
    returning * into v_debt;

  if not found then
    raise exception 'Debt not found or cannot be confirmed by this user';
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
  update public.debts
    set amount = p_amount,
        description = coalesce(p_description, ''),
        occurred_on = p_occurred_on,
        updated_at = now()
    where id = p_debt_id
      and created_by = auth.uid()
      and status = 'pending'
      and paid_amount = 0
      and p_amount > 0
      and char_length(coalesce(p_description, '')) <= 240
      and p_occurred_on is not null
    returning * into v_debt;
  if not found then
    raise exception 'Debt cannot be edited or was already confirmed';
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
  delete from public.debts
    where id = p_debt_id
      and created_by = auth.uid()
      and status = 'pending'
      and paid_amount = 0;
  if not found then
    raise exception 'Debt cannot be deleted or was already confirmed';
  end if;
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
  v_payment public.payments;
  v_new_paid numeric(12, 2);
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'Payment amount must be greater than zero';
  end if;

  select * into v_debt
    from public.debts
    where id = p_debt_id
      and (debtor_id = auth.uid() or creditor_id = auth.uid())
    for update;
  if not found or v_debt.status <> 'confirmed' then
    raise exception 'Debt not found or not confirmed';
  end if;

  v_new_paid := v_debt.paid_amount + p_amount;
  if v_new_paid > v_debt.amount then
    raise exception 'Payment exceeds the remaining amount';
  end if;

  insert into public.payments (debt_id, paid_by, amount, note)
    values (p_debt_id, auth.uid(), p_amount, coalesce(p_note, ''))
    returning * into v_payment;

  update public.debts
    set paid_amount = v_new_paid,
        status = case when v_new_paid = amount then 'paid'::public.debt_status else status end,
        updated_at = now()
    where id = p_debt_id;
  return v_payment;
end;
$$;

create or replace function public.create_friend_invitation(p_email text, p_token_hash text)
returns public.friend_invitations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation public.friend_invitations;
begin
  if p_email is null or position('@' in p_email) < 2 or p_token_hash is null or length(p_token_hash) < 32 then
    raise exception 'A valid email and secure token hash are required';
  end if;
  if lower(p_email) = lower(coalesce(auth.jwt() ->> 'email', '')) then
    raise exception 'You cannot invite your own email address';
  end if;
  insert into public.friend_invitations (inviter_id, invitee_email, token_hash)
    values (auth.uid(), lower(trim(p_email)), p_token_hash)
    returning * into v_invitation;
  return v_invitation;
end;
$$;

create or replace function public.accept_friend_invitation(p_token_hash text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation public.friend_invitations;
  v_user_id uuid := auth.uid();
begin
  select * into v_invitation
    from public.friend_invitations
    where token_hash = p_token_hash
      and status = 'pending'
      and expires_at > now()
      and lower(invitee_email) = lower(coalesce(auth.jwt() ->> 'email', ''))
    for update;
  if not found then
    raise exception 'Invitation is invalid, expired, or belongs to another email';
  end if;
  if v_invitation.inviter_id = v_user_id then
    raise exception 'You cannot accept your own invitation';
  end if;
  insert into public.friendships (user_a, user_b)
    values (least(v_invitation.inviter_id, v_user_id), greatest(v_invitation.inviter_id, v_user_id))
    on conflict do nothing;
  update public.friend_invitations set status = 'accepted' where id = v_invitation.id;
end;
$$;

revoke all on function public.respond_to_debt(uuid, boolean) from public;
revoke all on function public.update_pending_debt(uuid, numeric, text, date) from public;
revoke all on function public.delete_pending_debt(uuid) from public;
revoke all on function public.record_payment(uuid, numeric, text) from public;
revoke all on function public.create_friend_invitation(text, text) from public;
revoke all on function public.accept_friend_invitation(text) from public;
grant execute on function public.respond_to_debt(uuid, boolean) to authenticated;
grant execute on function public.update_pending_debt(uuid, numeric, text, date) to authenticated;
grant execute on function public.delete_pending_debt(uuid) to authenticated;
grant execute on function public.record_payment(uuid, numeric, text) to authenticated;
grant execute on function public.create_friend_invitation(text, text) to authenticated;
grant execute on function public.accept_friend_invitation(text) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipts', 'receipts', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])
on conflict (id) do nothing;

create policy "Users can view their receipt files"
  on storage.objects for select to authenticated
  using (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "Users can upload their receipt files"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "Users can delete their receipt files"
  on storage.objects for delete to authenticated
  using (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "Debt participants can view shared receipt files"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'receipts'
    and exists (
      select 1
      from public.receipts r
      join public.debts d on d.receipt_id = r.id
      where r.storage_path = storage.objects.name
        and (d.debtor_id = auth.uid() or d.creditor_id = auth.uid())
    )
  );
