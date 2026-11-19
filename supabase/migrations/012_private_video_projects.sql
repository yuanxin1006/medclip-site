begin;

alter table public.works add column if not exists video_project jsonb;

alter table public.works add constraint works_video_project_private
  check (video_project is null or (
    not published
    and coalesce(jsonb_typeof(video_project) = 'object'
      and video_project ->> 'version' = '1'
      and jsonb_typeof(video_project -> 'timeline') = 'object', false)
    and octet_length(video_project::text) <= 2097152
  ));

grant insert (video_project), update (video_project) on public.works to authenticated;

notify pgrst, 'reload schema';
commit;

