"use client";

import visual from "./music.module.css";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAuth } from "../../components/auth/AuthProvider";
import MusicPlayer from "../../components/music/MusicPlayer";
import TrackCover from "../../components/music/TrackCover";
import TrackFormModal from "../../components/music/TrackFormModal";
import WorksPlatform from "../../components/works/WorksPlatform";
import {
  deleteTrack,
  downloadOwnTrackAudio,
  getOwnTracks,
  getProfilesByIds,
} from "../../lib/music/tracks";
import { musicDownloadExtension, sanitizeMusicDownloadFilename } from "../../lib/music/download";
import { usePrivateMedia } from "../../components/works/usePrivateMedia";
import type { MusicTrack, MusicTrackWithAuthor, Profile } from "../../lib/music/types";

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : "请求未完成，请稍后重试。";
}

function formatDuration(duration: number | null): string {
  if (!duration || duration <= 0) return "--:--";
  return `${Math.floor(duration / 60)}:${String(Math.floor(duration % 60)).padStart(2, "0")}`;
}

function downloadFormatLabel(track: Pick<MusicTrack, "audio_path">): string {
  return musicDownloadExtension(track.audio_path ?? "").toUpperCase();
}

function authorFor(track: MusicTrack, profiles: Record<string, Profile>) {
  const profile = profiles[track.user_id.toLowerCase()];
  if (!profile) return null;
  return { id: profile.id, display_name: profile.display_name, avatar_url: profile.avatar_url };
}

function authorName(track: MusicTrackWithAuthor): string {
  return track.author?.display_name.trim() || "Unknown artist";
}

type TrackRowProps = {
  mine?: boolean;
  onDownload?: () => void;
  onDelete?: () => void;
  onEdit?: () => void;
  downloadDisabled?: boolean;
  onSelect: () => void;
  selected: boolean;
  track: MusicTrackWithAuthor;
};

function TrackRow({ mine = false, onDownload, onDelete, onEdit, downloadDisabled = false, onSelect, selected, track }: TrackRowProps) {
  const downloadFormat = downloadFormatLabel(track);
  const { url: coverUrl } = usePrivateMedia("music-covers", track.cover_path);
  return (
    <article id={mine ? undefined : "track-" + track.id} className={`music-song-card ${selected ? "is-selected" : ""}`}>
      <button className="music-song-select" onClick={onSelect} type="button">
        <TrackCover title={track.title} url={coverUrl} />
        <span className="music-song-copy">
          <strong>{track.title}</strong>
          <span>{authorName(track)}</span>
          <span className="music-tags">
            {track.genre && <i>{track.genre}</i>}
            {mine && <i>{track.audio_path ? "仅自己可见" : "草稿"}</i>}
          </span>
        </span>
        <span className="music-song-duration">{formatDuration(track.duration_seconds)}</span>
        <span className="music-song-play">▶</span>
      </button>
      {mine && (
        <span className="music-row-actions">
          {track.audio_path && onDownload && (
            <button disabled={downloadDisabled} onClick={onDownload} type="button">
              {downloadDisabled ? `正在准备 ${downloadFormat}…` : `下载 ${downloadFormat}`}
            </button>
          )}
          <button onClick={onEdit} type="button">编辑</button>
          <button className="is-danger" onClick={onDelete} type="button">删除</button>
        </span>
      )}
    </article>
  );
}

export default function MusicPage() {
  const { user, loading } = useAuth();
  if (loading) return <main className="platform-page"><p role="status">正在检查登录…</p></main>;
  if (!user) return <main className="platform-page"><h1>我的作品</h1><p>登录后查看自己的作品。</p><Link href="/auth">登录 / 注册</Link></main>;
  return <OwnMusicPage key={user.id} />;
}

function OwnMusicPage() {
  const router = useRouter();
  const { user, displayName, loading: authLoading } = useAuth();
  const requestVersion = useRef(0);
  const [ownTracks, setOwnTracks] = useState<MusicTrackWithAuthor[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [editingTrack, setEditingTrack] = useState<MusicTrack | null | undefined>(undefined);
  const [deletingTrackId, setDeletingTrackId] = useState<string | null>(null);
  const [downloadingTrackId, setDownloadingTrackId] = useState<string | null>(null);

  const loadTracks = useCallback(async () => {
    const version = ++requestVersion.current;
    setLoading(true);
    setError(null);
    try {
      if (!user) return;
      const mine = await getOwnTracks();
      const profiles = await getProfilesByIds([user.id]).catch(() => ({}));
      if (version === requestVersion.current) setOwnTracks(mine.map((track) => ({ ...track, author: authorFor(track, profiles) })));
    } catch (loadError) {
      if (version === requestVersion.current) setError(messageFrom(loadError));
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (authLoading) return;
    void loadTracks();
    return () => {
      requestVersion.current += 1;
    };
  }, [authLoading, loadTracks]);

  const tracksForUser = useMemo(() => ownTracks.filter((track) => track.user_id === user?.id), [ownTracks, user?.id]);
  const selectedTrack = tracksForUser.find((track) => track.id === selectedTrackId) ?? tracksForUser[0] ?? null;
  const audio = usePrivateMedia("music-audio", selectedTrack?.audio_path);
  const { url: selectedCover } = usePrivateMedia("music-covers", selectedTrack?.cover_path);

  const openUpload = () => {
    setNotice(null);
    if (!user) {
      router.push("/auth");
      return;
    }
    setEditingTrack(null);
  };

  const removeTrack = async (track: MusicTrack) => {
    if (!window.confirm(`确定删除《${track.title}》吗？音频和封面也会被删除，此操作不可撤销。`)) return;
    setDeletingTrackId(track.id);
    setError(null);
    setNotice(null);
    try {
      await deleteTrack(track.id);
      if (selectedTrackId === track.id) setSelectedTrackId(null);
      setNotice("作品、音频和封面已删除。");
      await loadTracks();
    } catch (deleteError) {
      const deletionMessage = messageFrom(deleteError);
      await loadTracks().catch(() => undefined);
      setError(deletionMessage);
    } finally {
      setDeletingTrackId(null);
    }
  };

  const downloadTrack = async (track: MusicTrack) => {
    if (!user) {
      router.push("/auth");
      return;
    }
    if (track.user_id.toLowerCase() !== user.id.toLowerCase()) {
      setError("只能下载自己的音乐作品。");
      return;
    }
    setDownloadingTrackId(track.id);
    setError(null);
    setNotice(null);
    let objectUrl: string | null = null;
    let link: HTMLAnchorElement | null = null;
    let cleanupDeferred = false;
    const cleanupDownload = () => {
      link?.remove();
      link = null;
      const urlToRevoke = objectUrl;
      objectUrl = null;
      if (urlToRevoke) window.URL.revokeObjectURL(urlToRevoke);
    };
    try {
      const { blob, title, format } = await downloadOwnTrackAudio(track.id);
      objectUrl = window.URL.createObjectURL(blob);
      link = document.createElement("a");
      link.href = objectUrl;
      link.download = sanitizeMusicDownloadFilename(title, format);
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      setNotice(`${format.toUpperCase()} 下载已开始。`);
      cleanupDeferred = true;
      window.setTimeout(cleanupDownload, 1000);
    } catch (downloadError) {
      setError(messageFrom(downloadError));
    } finally {
      if (!cleanupDeferred) cleanupDownload();
      setDownloadingTrackId(null);
    }
  };

  return (
    <main className={`platform-page music-page ${visual.page}`}>
      <section className="platform-page-heading">
        <div>
          <h1>我的作品</h1>
        </div>
        <button className="platform-secondary-button" onClick={openUpload} type="button">上传音乐音轨</button>
      </section>

      <WorksPlatform />

      {error && <div className="music-page-message is-error" role="alert">{error}<button onClick={() => void loadTracks()} type="button">重试</button></div>}
      {notice && <div className="music-page-message is-success" role="status">{notice}</div>}

      <section className="music-track-library-heading"><h2>我的音轨</h2></section>
      <div className="music-layout">
        <section className="music-catalog">
          {loading && <div className="music-empty-state">正在读取我的音轨…</div>}
          {!loading && !error && !tracksForUser.length && <div className="music-empty-state"><strong>还没有保存的歌曲</strong></div>}
          {tracksForUser.map((track) => <TrackRow key={track.id} mine downloadDisabled={downloadingTrackId === track.id}
            onDelete={() => void removeTrack(track)} onDownload={() => void downloadTrack(track)} onEdit={() => setEditingTrack(track)}
            onSelect={() => setSelectedTrackId(track.id)} selected={selectedTrack?.id === track.id} track={track} />)}
          {deletingTrackId && <p role="status">正在删除音轨和文件…</p>}
        </section>

        <aside className="music-now-playing">
          <p className="platform-kicker">正在播放</p>
          {selectedTrack ? (
            <>
              <TrackCover className="music-cover-large" title={selectedTrack.title} url={selectedCover} />
              <h2>{selectedTrack.title}</h2>
              <p>{authorName(selectedTrack)}</p>
              {selectedTrack.artist_name !== authorName(selectedTrack) && <small className="music-credit">作品署名：{selectedTrack.artist_name}</small>}
              <div className="music-tags">{selectedTrack.genre && <i>{selectedTrack.genre}</i>}</div>
              {selectedTrack.description && <p className="music-track-description">{selectedTrack.description}</p>}
              <MusicPlayer
                artist={authorName(selectedTrack)}
                durationSeconds={selectedTrack.duration_seconds ?? 0}
                error={audio.failed ? "无法读取私有歌曲。" : !selectedTrack.audio_path ? "这份草稿还没有音频。" : null}
                loading={audio.loading}
                src={audio.url ?? null}
                title={selectedTrack.title}
              />
              {user && selectedTrack.user_id.toLowerCase() === user.id.toLowerCase() && selectedTrack.audio_path && (
                <button
                  className="platform-secondary-button music-download-button"
                  disabled={downloadingTrackId === selectedTrack.id}
                  onClick={() => void downloadTrack(selectedTrack)}
                  type="button"
                >
                  {downloadingTrackId === selectedTrack.id ? `正在准备 ${downloadFormatLabel(selectedTrack)}…` : `下载 ${downloadFormatLabel(selectedTrack)}`}
                </button>
              )}
            </>
          ) : (
            <div className="music-empty-state"><strong>还未选择音乐</strong><span>从自己的音轨中选择一首试听。</span></div>
          )}
        </aside>
      </div>

      {editingTrack !== undefined && user && (!editingTrack || editingTrack.user_id === user.id) && (
        <TrackFormModal
          defaultArtist={displayName}
          initialTrack={editingTrack}
          onChanged={loadTracks}
          onClose={() => setEditingTrack(undefined)}
        />
      )}
    </main>
  );
}
