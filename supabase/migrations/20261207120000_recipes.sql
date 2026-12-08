-- Saved recipes sync like the other objects: one `records` row each, kind 'recipe'.
-- App versions without recipes skip rows of a kind they do not know.

alter table public.records drop constraint records_kind_check;
alter table public.records add constraint records_kind_check
  check (kind in ('entry', 'product', 'usage', 'settings', 'recipe'));
