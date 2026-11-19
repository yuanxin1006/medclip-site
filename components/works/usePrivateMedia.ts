"use client";

import { useEffect, useState } from "react";
import { useAuth } from "../auth/AuthProvider";
import { getSupabaseBrowserClient } from "../../lib/supabase/client";

export function usePrivateMedia(bucket: "work-media" | "music-audio" | "music-covers", path?: string | null, enabled = true) {
  const ownerId = useAuth().user?.id;
  const [result, setResult] = useState<{ key: string; url?: string; failed?: boolean }>();
  const key = enabled && ownerId && path?.startsWith(ownerId + "/") ? bucket + "/" + path : undefined;
  useEffect(() => {
    if (!key || !path) return;
    const abort = new AbortController();
    let url: string | undefined;
    void (async () => {
      try {
        const { data, error } = await getSupabaseBrowserClient().storage.from(bucket)
          .download(path, {}, { cache: "no-store", signal: abort.signal });
        if (abort.signal.aborted) return;
        if (error || !data?.size) throw new Error("媒体不可用");
        url = URL.createObjectURL(data);
        setResult({ key, url });
      } catch {
        if (!abort.signal.aborted) setResult({ key, failed: true });
      }
    })();
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
      setResult((current) => current?.key === key ? undefined : current);
    };
  }, [bucket, key, path]);
  return { url: key && result?.key === key ? result.url : undefined,
    failed: !!key && result?.key === key && result.failed,
    loading: !!key && result?.key !== key };
}
