-- Only one approved dispatch per request, including concurrent or replayed requests.
create schema if not exists medclip_private;
create table medclip_private.frame_vision_calls (
  request_id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  reserved_at timestamptz not null default now()
);
alter table medclip_private.frame_vision_calls enable row level security;
revoke all on medclip_private.frame_vision_calls from public, anon, authenticated;

create function public.medclip_reserve_frame_vision_call(target_user_id uuid, target_request_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into medclip_private.frame_vision_calls (request_id, user_id)
  values (target_request_id, target_user_id)
  on conflict (request_id) do nothing;
  return found;
end;
$$;

revoke all on function public.medclip_reserve_frame_vision_call(uuid, uuid) from public, anon, authenticated;
grant execute on function public.medclip_reserve_frame_vision_call(uuid, uuid) to service_role;
