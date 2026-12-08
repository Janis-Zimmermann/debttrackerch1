create table public.friend_aliases (
  owner_id uuid not null references auth.users(id) on delete cascade,
  friend_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, friend_id),
  constraint friend_aliases_distinct_users check (owner_id <> friend_id)
);

alter table public.friend_aliases enable row level security;

create policy "Users can view their own friend aliases"
  on public.friend_aliases for select to authenticated
  using (owner_id = auth.uid());

create policy "Users can add aliases for their friends"
  on public.friend_aliases for insert to authenticated
  with check (
    owner_id = auth.uid()
    and owner_id <> friend_id
    and exists (
      select 1 from public.friendships f
      where f.user_a = least(owner_id, friend_id)
        and f.user_b = greatest(owner_id, friend_id)
    )
  );

create policy "Users can update aliases for their friends"
  on public.friend_aliases for update to authenticated
  using (
    owner_id = auth.uid()
    and exists (
      select 1 from public.friendships f
      where f.user_a = least(owner_id, friend_id)
        and f.user_b = greatest(owner_id, friend_id)
    )
  )
  with check (
    owner_id = auth.uid()
    and owner_id <> friend_id
    and exists (
      select 1 from public.friendships f
      where f.user_a = least(owner_id, friend_id)
        and f.user_b = greatest(owner_id, friend_id)
    )
  );

create policy "Users can delete their own friend aliases"
  on public.friend_aliases for delete to authenticated
  using (owner_id = auth.uid());

grant select, insert, update, delete on public.friend_aliases to authenticated;

create or replace function public.remove_friend(p_friend_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'Authentication is required';
  end if;
  if p_friend_id is null or p_friend_id = v_user_id then
    raise exception 'A valid friend must be selected';
  end if;

  delete from public.friendships
    where user_a = least(v_user_id, p_friend_id)
      and user_b = greatest(v_user_id, p_friend_id);
  if not found then
    raise exception 'Friendship does not exist';
  end if;
end;
$$;

revoke all on function public.remove_friend(uuid) from public, anon, authenticated;
grant execute on function public.remove_friend(uuid) to authenticated;

do $$
begin
  alter publication supabase_realtime add table public.friend_aliases;
exception
  when duplicate_object then null;
end;
$$;
