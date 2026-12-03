import {loadExportMedia} from './editor-export-media.ts';
export function normalizeVideoSourceRange(firstSeconds:number,endSeconds:number,containerDurationMs:number){
 const startMs=Math.max(0,Math.ceil(firstSeconds*1000-1e-6)),endMs=Math.min(containerDurationMs,Math.floor(endSeconds*1000+1e-6));
 if(!Number.isFinite(firstSeconds)||!Number.isFinite(endSeconds)||!Number.isSafeInteger(startMs)||!Number.isSafeInteger(endMs)||startMs>=endMs)throw new Error('视频没有有效的可显示源区间。');
 return {startMs,endMs};
}
export async function readVideoSourceRange(file:Blob,containerDurationMs:number){
 const m=await loadExportMedia(),input=new m.Input({source:new m.BlobSource(file),formats:[m.MP4,m.QTFF,m.WEBM,m.MATROSKA]});
 try{const track=await input.getPrimaryVideoTrack();if(!track)throw new Error('素材没有视频轨。');return normalizeVideoSourceRange(await track.getFirstTimestamp(),await track.computeDuration(),containerDurationMs);}finally{input.dispose();}
}
