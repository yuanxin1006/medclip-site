import assert from 'node:assert/strict';
import {test} from 'node:test';
import {normalizeVideoTargets} from './editor-local-video-search.ts';
import {segmentLyricActions} from './editor-lyric-actions.ts';
import {planLyricsSpeeds} from './editor-lyrics-coverage.ts';
import {projectSongCaptions} from './editor-song-range.ts';
import type {TimelineCaption} from './editor-core.ts';
test('empty, distinct count and length fail independently; normalized repeats preserve legal capacity',()=>{
 assert.throws(()=>normalizeVideoTargets([]),/为空/);
 assert.throws(()=>normalizeVideoTargets([' ']),/空文字/);
 assert.equal(normalizeVideoTargets(Array.from({length:24},(_,i)=>'target '+i)).length,24);
 assert.throws(()=>normalizeVideoTargets(Array.from({length:25},(_,i)=>'target '+i)),/超过 24/);
 assert.equal(normalizeVideoTargets(['a'.repeat(160)])[0].length,160);
 assert.throws(()=>normalizeVideoTargets(['a'.repeat(161)]),/超过 160/);
 assert.deepEqual(normalizeVideoTargets([' one  target ','one target']),['one target']);
});
test('nine unmapped ASR cues retain text, IDs, timing and review state in the explicit existing-subtitle mode',()=>{
 const cues:TimelineCaption[]=Array.from({length:9},(_,i)=>({id:'cue'+i,text:'为爱坚守'+i,startMs:i*7000,endMs:i*7000+6000,provenance:'ASR',needsReview:true}));
 const before=structuredClone(cues),range={sourceDurationMs:263240,sourceInMs:0,sourceOutMs:69600};
 const mapped=projectSongCaptions(cues,range);
 const targets=segmentLyricActions({captions:mapped,useExistingTiming:true});
 assert.equal(targets.length,9);assert.equal(normalizeVideoTargets(targets.map(t=>t.actionConcept!)).length,9);
 targets.forEach((t,i)=>{assert.equal(t.lyricSegmentId,cues[i].id);assert.equal(t.songStartMs,cues[i].startMs);assert.equal(t.songEndMs,cues[i].endMs);assert.equal(t.cue?.provenance,'ASR');assert.equal(t.cue?.needsReview,true);});
 assert.deepEqual(cues,before);
 const mixed=segmentLyricActions({captions:[{...cues[0],text:'听诊'},cues[1]],useExistingTiming:true});
 assert.deepEqual(mixed.map(t=>t.actionConcept),['听诊',cues[1].text]);
 assert.equal(segmentLyricActions({captions:[{...cues[0],provenance:'REVIEWED_LYRIC',lyricSongDigest:'a'.repeat(64),needsReview:false}],songDigest:'a'.repeat(64)})[0].songStartMs,0);
});
test('eight valid filler assets support a 69600ms song without semantic evidence; empty and invalid inputs remain rejected',()=>{
 const library=Array.from({length:8},(_,i)=>({assetId:'v'+i,name:'v',sourceUrl:'blob:v'+i,digest:String(i).repeat(64),durationMs:7000}));
 const request={selections:[],targets:[],library,mode:'timed' as const,fill:'continue' as const,speedFill:'video' as const,allowSlowerVideo:true};
 assert.throws(()=>planLyricsSpeeds({...request,library:[]},69600),/可用的本地视频/);
 const plan=planLyricsSpeeds(request,69600);assert.equal(plan.gaps.length,0);assert.equal(plan.songRate,1);
 assert.ok(plan.clips.every(c=>!c.semantic&&c.sourceInMs>=0&&c.sourceOutMs<=c.video.durationMs&&(c.playbackRate??1)>=.75));
 assert.ok(planLyricsSpeeds({...request,allowSlowerVideo:false},69600).clips.every(c=>(c.playbackRate??1)>=.8));
 assert.ok(planLyricsSpeeds(request,100000).gaps.length>0);
});
