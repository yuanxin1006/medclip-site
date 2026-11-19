"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

export default function VideoProjectSaveDialog({ title, authenticated, onSave, onClose, finalVideo = false }: {
  title: string;
  finalVideo?: boolean;
  authenticated: boolean;
  onSave: (title: string) => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [name, setName] = useState(title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="platform-modal" aria-labelledby="save-video-title"
    onCancel={(event) => { event.preventDefault(); if (!pending.current) onClose(); }}>
    <form className="auth-form" onSubmit={async (event) => {
      event.preventDefault();
      if (!authenticated || pending.current) return;
      pending.current = true; setBusy(true); setError("");
      try { await onSave(name); onClose(); }
      catch (cause) { setError(cause instanceof Error ? cause.message : "保存失败，请重试。"); }
      finally { pending.current = false; setBusy(false); }
    }}>
      <h2 id="save-video-title">{finalVideo ? "保存视频成片" : "保存作品"}</h2>
      <p>{finalVideo ? "仅上传当前可播放的成片文件及其中的声音，最大 50 MB。保存后仅你可见，可在「我的作品」播放。" : "保存到「我的作品」，仅你可见。保存内容包括剪辑工程、字幕和素材指纹。原文件留在本机，继续编辑时需要重新关联。"}</p>
      {authenticated ? <label>作品名称<input autoFocus required maxLength={200} value={name}
        disabled={busy} onChange={(event) => setName(event.target.value)} /></label> :
        <Link href="/auth">登录 / 注册</Link>}
      {error && <p role="alert">{error}</p>}
      <button className="platform-secondary-button" type="button" disabled={busy} onClick={onClose}>取消</button>
      {authenticated && <button className="platform-primary-button" type="submit" disabled={busy || !name.trim()}>{busy ? "正在保存…" : finalVideo ? "保存私有成片" : "保存私有工程"}</button>}
    </form>
  </dialog>;
}

