-- Food Log central database.
--
-- Each user's diary, saved products, usage records and settings sync through one table,
-- `records`, one row per object, holding the object exactly as the app stores it. Row-level
-- security limits every user to their own rows. AI keys are never sent here.
--
-- `shared_products` is a common barcode table: nutrition values that any signed-in user read
-- from a label photo, readable by everyone. Who contributed a row is stored but not readable.

-- ---------------------------------------------------------------- records

create sequence public.records_seq;

create table public.records (
  user_id    uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  kind       text        not null check (kind in ('entry', 'product', 'usage', 'settings')),
  id         text        not null check (length(id) between 1 and 200),
  data       jsonb       not null default '{}'::jsonb check (pg_column_size(data) < 262144),
  updated_at timestamptz not null,           -- the client's last-change time; newest wins
  deleted    boolean     not null default false,
  server_seq bigint      not null default nextval('public.records_seq'),  -- pull cursor
  primary key (user_id, kind, id)
);

create index records_user_seq on public.records (user_id, server_seq);

-- Every insert or update gets a fresh sequence number, so devices can pull "everything
-- changed since N".
create function public.records_bump_seq() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.server_seq := nextval('public.records_seq');
  return new;
end $$;

create trigger records_bump_seq before insert or update on public.records
  for each row execute function public.records_bump_seq();

alter table public.records enable row level security;

create policy "own rows: read"   on public.records for select to authenticated using (user_id = (select auth.uid()));
create policy "own rows: insert" on public.records for insert to authenticated with check (user_id = (select auth.uid()));
create policy "own rows: update" on public.records for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own rows: delete" on public.records for delete to authenticated using (user_id = (select auth.uid()));

revoke all on public.records from anon, authenticated;
grant select, insert, update, delete on public.records to authenticated;
grant usage on sequence public.records_seq to authenticated;

-- Push a batch: [{kind, id, data, updated_at, deleted}]. A row is only overwritten by a
-- version at least as new, so a device holding an old copy cannot clobber a newer one.
-- Runs as the caller, so the row-level policies above still apply.
create function public.push_records(items jsonb) returns integer
language plpgsql security invoker set search_path = '' as $$
declare n integer;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  if jsonb_typeof(items) <> 'array' or jsonb_array_length(items) > 500 then
    raise exception 'items must be an array of at most 500 records';
  end if;
  insert into public.records as r (user_id, kind, id, data, updated_at, deleted)
  select auth.uid(), i.kind, i.id,
         case when coalesce(i.deleted, false) then '{}'::jsonb else coalesce(i.data, '{}'::jsonb) end,
         i.updated_at, coalesce(i.deleted, false)
  from jsonb_to_recordset(items) as i (kind text, id text, data jsonb, updated_at timestamptz, deleted boolean)
  on conflict (user_id, kind, id) do update
    set data = excluded.data, updated_at = excluded.updated_at, deleted = excluded.deleted
    where r.updated_at <= excluded.updated_at;
  get diagnostics n = row_count;
  return n;
end $$;

revoke execute on function public.push_records(jsonb) from public, anon;
grant execute on function public.push_records(jsonb) to authenticated;

-- Deletes the caller's account; `records` rows go with it (on delete cascade).
create function public.delete_my_account() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  delete from auth.users where id = auth.uid();
end $$;

revoke execute on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

-- ---------------------------------------------------------------- shared products

create table public.shared_products (
  code           text        primary key check (code ~ '^[0-9]{8,14}$' and code !~ '^2'),
  product        jsonb       not null check (pg_column_size(product) < 16384),
  source         text        not null check (source in ('label')),
  contributed_by uuid        default auth.uid() references auth.users (id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

alter table public.shared_products enable row level security;

create policy "anyone can read"          on public.shared_products for select to anon, authenticated using (true);
create policy "signed-in users can add"  on public.shared_products for insert to authenticated with check (contributed_by = (select auth.uid()));
create policy "contributors can correct" on public.shared_products for update to authenticated
  using (contributed_by = (select auth.uid())) with check (contributed_by = (select auth.uid()));

-- Column-level grants: contributed_by is never readable through the API.
revoke all on public.shared_products from anon, authenticated;
grant select (code, product, source, created_at, updated_at) on public.shared_products to anon, authenticated;
grant insert (code, product, source) on public.shared_products to authenticated;
grant update (product, updated_at) on public.shared_products to authenticated;
