import {runFrameVisionTask} from "../lib/ai/tasks";
import {captureFrameSamplesAtTimes, type FrameSamplingSource} from "./editor-video-sampling";
import {FRAME_VISION_TASK, FRAME_VISION_CONSENT, parseFrameObservations} from "../supabase/functions/_shared/ai-tasks/frame-vision-contract";
import type {FrameVisionEvidence} from "./editor/FrameVisionPanel";
export async function describeProductionVideo(source: FrameSamplingSource & {assetDurationMs:number}, digest: string,
 targets: readonly string[], ownerUserId: string, signal: AbortSignal): Promise<FrameVisionEvidence> {
 const samples=await captureFrameSamplesAtTimes(source,[Math.floor(source.assetDurationMs*.25),Math.floor(source.assetDurationMs*.75)],{maxSide:640,signal});
 if(samples.length!==2 || samples[0].sourceTimeMs>=samples[1].sourceTimeMs)throw new Error("未能取得两个有效源时间的真实视频帧。");
 const frames=samples.map(sample=>({frameId:crypto.randomUUID(),sourceAssetId:source.assetId,sourceSampleTimeMs:sample.sourceTimeMs,image:sample.image}));
 const requestId=crypto.randomUUID();
 const response=await runFrameVisionTask({task:FRAME_VISION_TASK,provider:"doubao",input:{frames,sourceAssetDigest:digest,targets,
 consent:{policy:FRAME_VISION_CONSENT,accepted:true,requestId,frameIds:frames.map(frame=>frame.frameId)}}},signal);
 if(response.metadata?.generationOccurred!==true || response.provider!=="doubao" || response.result.capability!=="VISION")throw new Error("视觉服务未返回真实分析结果。");
 const observations=parseFrameObservations(response.result.data,frames.map(frame=>frame.frameId));
 if(!observations)throw new Error("视觉结果与当前视频帧不匹配。");
 return {assetId:source.assetId,sourceUrl:source.sourceUrl,sourceAssetDigest:digest,ownerUserId,source:"LIVE_UPSTREAM",requestId,
 observations:observations.map((row,i)=>({...row,sourceSampleTimeMs:frames[i].sourceSampleTimeMs,previewImage:frames[i].image}))};
}
