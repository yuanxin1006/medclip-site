import {strict as assert} from 'node:assert';import {test} from 'node:test';import {normalizeVideoSourceRange} from './editor-video-source-range.ts';import {buildLyricsCoverage,planLyricsSpeeds} from './editor-lyrics-coverage.ts';
test('positive first video PTS is preserved in source coordinates rather than filled with a nonexistent frame',()=>{
 assert.deepEqual(normalizeVideoSourceRange(0.0333666666667,7.007,7007),{startMs:34,endMs:7007});assert.throws(()=>normalizeVideoSourceRange(NaN,7,7000));
 const library=Array.from({length:8},(_,i)=>({assetId:'v'+i,name:'v',sourceUrl:'blob:v',digest:String(i).repeat(64),durationMs:7007,sourceStartMs:34}));
 const request={library,selections:[],targets:[],mode:'timed' as const,fill:'continue' as const,speedFill:'video' as const};
 const plan=planLyricsSpeeds(request,69600);assert.equal(plan.gaps.length,0);assert.ok(plan.clips.every(c=>c.sourceInMs>=34&&c.sourceOutMs<=7007));
 const partial=buildLyricsCoverage({...request,fill:'off'},69600);assert.equal(partial.remainingUnusedMs,8*(7007-34));
});
