begin;

-- These buckets serve session-authenticated media only. SELECT is also used
-- internally by the Storage URL signing routes, so ownership alone is not enough.
create policy "Private work media requires an authenticated storage operation"
on storage.objects as restrictive for select to authenticated
using (
  bucket_id not in ('work-media', 'music-audio', 'music-covers')
  or storage.allow_any_operation(array[
    'object.get_authenticated', 'object.get_authenticated_info', 'object.head_authenticated_info',
    'object.list', 'object.list_v2', 'render.image_authenticated',
    'object.upload', 'object.upload_update', 'object.copy', 'object.move',
    'object.delete', 'object.delete_many'
  ])
);

commit;
