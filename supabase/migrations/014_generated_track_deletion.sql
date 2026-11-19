begin;

-- The existing foreign key clears final_track_id on owner deletion. Keep the
-- completed operation and its dispatch evidence while allowing that FK action.
alter table medclip_private.music_generation_operations
  drop constraint music_generation_operations_state_data_consistent;
alter table medclip_private.music_generation_operations
  add constraint music_generation_operations_state_data_consistent check (
    (state = 'RESERVED' and provider_call_count = 0 and final_track_id is null and failure_code is null)
    or (state in ('PROVIDER_IN_FLIGHT', 'FINALIZING') and provider_call_count = 1 and final_track_id is null and failure_code is null)
    or (state = 'COMPLETED' and provider_call_count = 1 and failure_code is null)
    or (state in ('FAILED', 'UNKNOWN') and provider_call_count between 0 and 1 and final_track_id is null and failure_code is not null)
  );

create or replace function medclip_private.require_completed_music_track()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.state = 'COMPLETED' and new.final_track_id is null then
    if tg_op = 'UPDATE' then
      if old.state = 'COMPLETED' then return new; end if;
    end if;
    raise exception 'A newly completed music operation requires its final track.' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function medclip_private.require_completed_music_track() from public, anon, authenticated;
create trigger require_completed_music_track before insert or update of state, final_track_id
on medclip_private.music_generation_operations for each row execute function medclip_private.require_completed_music_track();

commit;

