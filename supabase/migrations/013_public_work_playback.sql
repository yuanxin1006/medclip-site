begin;

alter table public.works add column is_video_export boolean not null default false;
grant insert (is_video_export) on public.works to authenticated;
alter table public.works add constraint works_export_separate_from_project
  check (not is_video_export or (video_project is null and source_music_track_id is null));

-- A public playback request rechecks publication through the public-media
-- handler. Only the owner can issue Storage signatures for private editing.
drop policy if exists "Published track media or owner can read" on storage.objects;
create policy "Track owner can read media" on storage.objects for select to authenticated
using (
  bucket_id in ('music-audio', 'music-covers')
  and array_length(storage.foldername(name), 1) = 2
  and (storage.foldername(name))[1] = (select auth.uid()::text)
  and exists (
    select 1 from public.music_tracks t
    where t.id::text = (storage.foldername(name))[2] and t.user_id = (select auth.uid())
  )
);

drop policy if exists "Published work media or owner can read" on storage.objects;
create policy "Work owner can read attached media" on storage.objects for select to authenticated
using (
  bucket_id = 'work-media'
  and (storage.foldername(name))[1] = (select auth.uid()::text)
  and exists (
    select 1 from public.work_assets a
    where a.storage_path = name and a.user_id = (select auth.uid())
  )
);

create or replace function public.medclip_public_generated_music()
returns table(id uuid, title text, artist_name text, cover_path text, duration_seconds integer)
language sql stable security definer
set search_path = ''
as $$
  select t.id, t.title, t.artist_name, t.cover_path, t.duration_seconds
  from public.music_tracks t
  where t.published and t.duration_seconds > 0
    and t.audio_path = t.user_id::text || '/' || t.id::text || '/audio.mp3'
    and exists (
      select 1
      from medclip_private.music_generation_operations g
      join storage.objects o on o.bucket_id = 'music-audio' and o.name = t.audio_path
      where g.final_track_id = t.id and g.user_id = t.user_id and g.state = 'COMPLETED'
        and o.updated_at <= g.updated_at
    )
  order by t.updated_at desc, t.id
  limit 6;
$$;
revoke all on function public.medclip_public_generated_music() from public, anon, authenticated;
grant execute on function public.medclip_public_generated_music() to anon, authenticated;

-- A marked final export must point to a persisted video before it can go public.
create or replace function public.medclip_validate_video_export_release()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.published and new.is_video_export and not exists (
    select 1 from public.work_assets a
    join storage.objects o on o.bucket_id = 'work-media' and o.name = a.storage_path
    where a.work_id = new.id and a.user_id = new.user_id and a.asset_type = 'video'
      and a.duration_seconds > 0 and (o.metadata ->> 'size') ~ '^[1-9][0-9]{0,8}$'
      and (o.metadata ->> 'size')::bigint <= 50000000
  ) then
    raise exception '可播放的视频成片缺失，或超过 50 MB 限制。' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.medclip_validate_video_export_release() from public, anon, authenticated;
create trigger medclip_validate_video_export_release before insert or update of published, is_video_export
on public.works for each row execute function public.medclip_validate_video_export_release();

notify pgrst, 'reload schema';
commit;

