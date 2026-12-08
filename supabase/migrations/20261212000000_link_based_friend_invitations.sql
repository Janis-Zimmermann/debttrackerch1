alter table public.friend_invitations
  add column if not exists declined_at timestamptz;

alter table public.friend_invitations
  alter column invitee_email drop not null;

alter table public.friend_invitations enable row level security;

drop policy if exists "Users can view invitations they sent or received"
  on public.friend_invitations;
drop policy if exists "Inviters can view invitations they sent"
  on public.friend_invitations;

create policy "Inviters can view invitations they sent"
  on public.friend_invitations for select to authenticated
  using (inviter_id = auth.uid());

grant select on public.friend_invitations to authenticated;

drop function if exists public.create_friend_invitation(text, text);

create or replace function public.create_friend_invitation(p_token_hash text)
returns public.friend_invitations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation public.friend_invitations;
  v_inviter_id uuid := auth.uid();
begin
  if v_inviter_id is null then
    raise exception 'Authentication is required';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'A valid secure token hash is required';
  end if;

  insert into public.friend_invitations (inviter_id, invitee_email, token_hash)
    values (v_inviter_id, null, p_token_hash)
    returning * into v_invitation;
  return v_invitation;
end;
$$;

create or replace function public.preview_friend_invitation(p_token_hash text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation public.friend_invitations;
  v_inviter_name text;
  v_status text;
  v_user_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if auth.uid() is null then
    raise exception 'Authentication is required to inspect an invitation';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' then
    return null;
  end if;

  update public.friend_invitations
    set status = 'expired'
    where token_hash = p_token_hash
      and (invitee_email is null or lower(invitee_email) = v_user_email)
      and status = 'pending'
      and expires_at <= now();

  select i.* into v_invitation
    from public.friend_invitations i
    where i.token_hash = p_token_hash
      and (i.invitee_email is null or lower(i.invitee_email) = v_user_email);

  if not found then
    return null;
  end if;

  select coalesce(nullif(p.display_name, ''), 'Ein DebtTracker-Nutzer')
    into v_inviter_name
    from public.profiles p
    where p.id = v_invitation.inviter_id;
  v_inviter_name := coalesce(v_inviter_name, 'Ein DebtTracker-Nutzer');

  v_status := case
    when v_invitation.inviter_id = auth.uid() then 'self_invite'
    when v_invitation.declined_at is not null then 'declined'
    when v_invitation.status = 'pending' and exists (
      select 1 from public.friendships f
      where f.user_a = least(v_invitation.inviter_id, auth.uid())
        and f.user_b = greatest(v_invitation.inviter_id, auth.uid())
    ) then 'already_friends'
    else v_invitation.status::text
  end;

  return jsonb_build_object(
    'inviter_name', v_inviter_name,
    'status', v_status,
    'expires_at', v_invitation.expires_at
  );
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
  v_user_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if v_user_id is null then
    raise exception 'Authentication is required to accept an invitation';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Invitation link is invalid';
  end if;

  select * into v_invitation
    from public.friend_invitations
    where token_hash = p_token_hash
      and (invitee_email is null or lower(invitee_email) = v_user_email)
    for update;
  if not found then
    raise exception 'Invitation link is invalid or belongs to another account';
  end if;
  if v_invitation.inviter_id = v_user_id then
    raise exception 'You cannot accept your own invitation';
  end if;
  if v_invitation.status = 'accepted' then
    raise exception 'Invitation link was already used';
  end if;
  if v_invitation.declined_at is not null or v_invitation.status = 'revoked' then
    raise exception 'Invitation link is no longer active';
  end if;
  if v_invitation.status = 'expired' or v_invitation.expires_at <= now() then
    raise exception 'Invitation expired';
  end if;
  if v_invitation.status <> 'pending' then
    raise exception 'Invitation link is no longer active';
  end if;

  insert into public.friendships (user_a, user_b)
    values (least(v_invitation.inviter_id, v_user_id), greatest(v_invitation.inviter_id, v_user_id))
    on conflict do nothing;
  update public.friend_invitations
    set status = 'accepted'
    where id = v_invitation.id;
end;
$$;

create or replace function public.decline_friend_invitation(p_token_hash text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation public.friend_invitations;
  v_user_id uuid := auth.uid();
  v_user_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if v_user_id is null then
    raise exception 'Authentication is required to decline an invitation';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Invitation link is invalid';
  end if;

  select * into v_invitation
    from public.friend_invitations
    where token_hash = p_token_hash
      and (invitee_email is null or lower(invitee_email) = v_user_email)
    for update;
  if not found then
    raise exception 'Invitation link is invalid or belongs to another account';
  end if;
  if v_invitation.inviter_id = v_user_id then
    raise exception 'You cannot decline your own invitation';
  end if;
  if v_invitation.status = 'accepted' then
    raise exception 'Invitation link was already used';
  end if;
  if v_invitation.declined_at is not null or v_invitation.status = 'revoked' then
    raise exception 'Invitation link is no longer active';
  end if;
  if v_invitation.status = 'expired' or v_invitation.expires_at <= now() then
    raise exception 'Invitation expired';
  end if;
  if v_invitation.status <> 'pending' then
    raise exception 'Invitation link is no longer active';
  end if;

  update public.friend_invitations
    set status = 'revoked',
        declined_at = now()
    where id = v_invitation.id;
end;
$$;

revoke all on function public.create_friend_invitation(text) from public, anon, authenticated;
revoke all on function public.preview_friend_invitation(text) from public, anon, authenticated;
revoke all on function public.accept_friend_invitation(text) from public, anon, authenticated;
revoke all on function public.decline_friend_invitation(text) from public, anon, authenticated;
grant execute on function public.create_friend_invitation(text) to authenticated;
grant execute on function public.preview_friend_invitation(text) to authenticated;
grant execute on function public.accept_friend_invitation(text) to authenticated;
grant execute on function public.decline_friend_invitation(text) to authenticated;

notify pgrst, 'reload schema';
