begin;

-- Keep a server-only rollback inventory. No media paths or files are changed.
create table medclip_private.former_public_works (
  kind text not null check (kind in ('track', 'work')),
  id uuid not null,
  owner_id uuid not null,
  primary key (kind, id)
);
revoke all on medclip_private.former_public_works from public, anon, authenticated;
alter table medclip_private.former_public_works enable row level security;

drop policy if exists "Published tracks are publicly readable" on public.music_tracks;
drop policy if exists "Users read published or own tracks" on public.music_tracks;
create policy "Track owner can read row" on public.music_tracks for select to authenticated
using (user_id = (select auth.uid()));

drop policy if exists "Published works are publicly readable" on public.works;
drop policy if exists "Users read published or own works" on public.works;
create policy "Work owner can read row" on public.works for select to authenticated
using (user_id = (select auth.uid()));

drop policy if exists "Published work assets are publicly readable" on public.work_assets;
drop policy if exists "Users read published or own work assets" on public.work_assets;
create policy "Work owner can read attachment row" on public.work_assets for select to authenticated
using (user_id = (select auth.uid()));

drop function if exists public.medclip_public_generated_music();
drop policy if exists "Published track media or owner can read" on storage.objects;
drop policy if exists "Published work media or owner can read" on storage.objects;
update storage.buckets set public = false where id in ('work-media', 'music-audio', 'music-covers');

insert into medclip_private.former_public_works
select 'track', id, user_id from public.music_tracks where published
union all
select 'work', id, user_id from public.works where published;
update public.music_tracks set published = false where published;
update public.works set published = false where published;
alter table public.music_tracks add constraint music_tracks_always_private check (not published);
alter table public.works add constraint works_always_private check (not published);

-- The user library remains on the existing tables. Expose only the caller's
-- completed generated tracks with their original, still-persisted media.
create function public.medclip_own_generated_music()
returns table(id uuid, title text, artist_name text, cover_path text, audio_path text, duration_seconds integer)
language sql stable security definer
set search_path = ''
as $$
  select t.id, t.title, t.artist_name, t.cover_path, t.audio_path, t.duration_seconds
  from public.music_tracks t
  where t.user_id = (select auth.uid()) and t.duration_seconds > 0
    and t.audio_path = t.user_id::text || '/' || t.id::text || '/audio.mp3'
    and exists (
      select 1 from medclip_private.music_generation_operations g
      join storage.objects o on o.bucket_id = 'music-audio' and o.name = t.audio_path
      where g.final_track_id = t.id and g.user_id = t.user_id and g.state = 'COMPLETED'
        and o.updated_at <= g.updated_at
    )
  order by t.updated_at desc, t.id
  limit 6;
$$;
revoke all on function public.medclip_own_generated_music() from public, anon, authenticated;
grant execute on function public.medclip_own_generated_music() to authenticated;

notify pgrst, 'reload schema';
commit;
