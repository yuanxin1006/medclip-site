import assert from "node:assert/strict";
import { test } from "node:test";
import { createMedicalReviewInput } from "../../app/test-support/editor-proposal-review-fixture.ts";
import { parseSavedVideoProject, type SavedVideoProject } from "./video-project.ts";

function snapshot(): SavedVideoProject {
  const timeline = createMedicalReviewInput().project;
  timeline.secondaryAudioClips = [{
    id:"voice", name:"voice.wav", sourceUrl:"blob:session-only", sourceDurationMs:2_000,
    timelineStartMs:0, sourceStartMs:0, sourceEndMs:2_000, volume:1, fadeInMs:0, fadeOutMs:0, sourceType:"voice"
  }];
  const hash = "a".repeat(64);
  return {
    version:1, timeline, audio:{mode:"external", originalVolume:1, musicVolume:0.25},
    files:{
      visual:timeline.assets.map(({id,name,durationMs})=>({id,name,durationMs,sha256:hash})),
      mainAudio:[{id:"song",name:"song.wav",durationMs:10_000,sha256:hash}],
      secondaryAudio:[{id:"voice",name:"voice.wav",durationMs:2_000,sha256:hash}]
    }
  };
}

test("private video snapshot retains editable state and drops expired audio URLs", () => {
  const source=snapshot();
  const saved=parseSavedVideoProject(JSON.parse(JSON.stringify(source)));
  assert.ok(saved);
  assert.equal(saved.timeline.ratio,"16:9");
  assert.deepEqual(saved.timeline.audioSelection,source.timeline.audioSelection);
  assert.deepEqual(saved.timeline.tracks,source.timeline.tracks);
  assert.equal(saved.timeline.secondaryAudioClips?.[0].sourceUrl,"");
  assert.deepEqual(saved.files,source.files);
});

test("incomplete audio or visual manifests cannot open as restorable work", () => {
  const missing=snapshot(); missing.files.visual.pop();
  assert.equal(parseSavedVideoProject(missing),null);
  const wrongAudio=snapshot(); wrongAudio.files.mainAudio[0]={...wrongAudio.files.mainAudio[0],durationMs:1_000};
  assert.equal(parseSavedVideoProject(wrongAudio),null);
});

