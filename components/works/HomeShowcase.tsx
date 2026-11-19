"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import TrackCover from "../music/TrackCover";
import { getFeaturedGeneratedTracks, type FeaturedGeneratedTrack } from "../../lib/music/tracks";
import { getOwnWorks } from "../../lib/works/works";
import type { WorkWithAssets } from "../../lib/works/types";
import WorkAssetMedia from "./WorkAssetMedia";
import { usePrivateMedia } from "./usePrivateMedia";

function Song({ track }: { track: FeaturedGeneratedTrack }) {
  const [requested, setRequested] = useState(false);
  const [failed, setFailed] = useState(false);
  const cover = usePrivateMedia("music-covers", track.cover_path);
  const audio = usePrivateMedia("music-audio", track.audio_path, requested);
  return <article>
    <TrackCover title={track.title} url={cover.url} />
    <div><h4>{track.title}</h4><p>{track.artist_name}</p></div>
    {failed || audio.failed ? <p role="status">歌曲暂时无法播放。</p> : audio.url ?
      <audio aria-label={"播放 " + track.title} controls preload="metadata" src={audio.url} onError={() => setFailed(true)} /> :
      requested ? <p role="status">正在读取歌曲…</p> :
        <button type="button" className="platform-secondary-button" aria-label={"加载 " + track.title} onClick={() => setRequested(true)}>加载歌曲</button>}
  </article>;
}

export default function HomeShowcase({ className, ownerId }: { className: string; ownerId: string }) {
  const [tracks, setTracks] = useState<FeaturedGeneratedTrack[]>();
  const [works, setWorks] = useState<WorkWithAssets[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void Promise.allSettled([getFeaturedGeneratedTracks(), getOwnWorks()]).then(([music, video]) => {
      if (!active) return;
      setTracks(music.status === "fulfilled" ? music.value : []);
      setWorks(video.status === "fulfilled" ? video.value.filter((work) => work.user_id === ownerId && work.is_video_export
        && work.assets.some((asset) => asset.asset_type === "video")).slice(0, 6) : []);
      setFailed(music.status === "rejected" || video.status === "rejected");
    });
    return () => { active = false; };
  }, [ownerId]);
  return <section className={className} aria-labelledby="home-showcase-title">
    <header><h2 id="home-showcase-title">我的近期作品</h2><Link href="/music#my-works">查看我的作品</Link></header>
    {!tracks || !works ? <p role="status">正在读取我的作品…</p> : failed ? <p role="status">部分作品暂时无法读取。</p>
      : !tracks.length && !works.length ? <p>还没有保存的歌曲或视频成片。</p> : null}
    {!!tracks?.length && <><h3>我的 AI 歌曲</h3>
      <div data-showcase-grid>{tracks.map((track) => <Song key={track.id} track={track} />)}</div></>}
    {!!works?.length && <><h3>我的视频成片</h3>
      <div data-showcase-grid>{works.map((work) => {
        const video = work.assets.find((asset) => asset.asset_type === "video");
        return video && <article key={work.id}><h4>{work.title}</h4><WorkAssetMedia key={video.storage_path} asset={video} title={work.title} /></article>;
      })}</div></>}
  </section>;
}
