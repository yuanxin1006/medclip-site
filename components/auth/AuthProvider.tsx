"use client";

import type { User } from "@supabase/supabase-js";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentProfile, signOut as signOutCurrentSession, subscribeToAuthChanges } from "../../lib/auth/auth";
import type { Profile } from "../../lib/music/types";
import { getSupabaseBrowserClient } from "../../lib/supabase/client";

type AuthContextValue = {
  user: User | null;
  profile: Profile | null;
  displayName: string;
  loading: boolean;
  error: string | null;
  refreshProfile: () => Promise<void>;
  signOut: () => Promise<void>;
  clearError: () => void;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export default function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestVersion = useRef(0);

  const syncUser = useCallback(async (nextUser: User | null) => {
    const version = ++requestVersion.current;
    setUser(nextUser);
    setLoading(false);
    setProfile((current) => current?.id === nextUser?.id ? current : null);
    setError(null);
    if (!nextUser) {
      return;
    }

    try {
      const nextProfile = await getCurrentProfile(nextUser.id);
      if (version === requestVersion.current) setProfile(nextProfile);
    } catch {
      if (version === requestVersion.current) setProfile(null);
    }
  }, []);

  useEffect(() => {
    let active = true;
    let unsubscribe = () => {};
    let deferredAuthSync: number | undefined;
    const timeout = window.setTimeout(() => {
      if (!active) return;
      setError("登录检查未及时响应，请稍后重试。");
      setLoading(false);
    }, 10_000);
    try {
      const supabase = getSupabaseBrowserClient();
      unsubscribe = subscribeToAuthChanges((_event, session) => {
        if (!active) return;
        const nextUser = session?.user ?? null;
        if (deferredAuthSync !== undefined) window.clearTimeout(deferredAuthSync);
        deferredAuthSync = window.setTimeout(() => {
          deferredAuthSync = undefined;
          if (active) { window.clearTimeout(timeout); void syncUser(nextUser); }
        }, 0);
      });
      void supabase.auth.getSession().then(({ data, error: sessionError }) => {
        if (!active) return;
        window.clearTimeout(timeout);
        if (sessionError) {
          setError("无法恢复登录状态，请重新登录。");
          setLoading(false);
          return;
        }
        void syncUser(data.session?.user ?? null);
      }).catch(() => {
        if (!active) return;
        window.clearTimeout(timeout);
        setError("无法恢复登录状态，请重新登录。");
        setLoading(false);
      });
    } catch {
      window.clearTimeout(timeout);
      setError("Supabase 尚未正确配置。");
      setLoading(false);
    }
    return () => {
      active = false;
      window.clearTimeout(timeout);
      if (deferredAuthSync !== undefined) window.clearTimeout(deferredAuthSync);
      unsubscribe();
    };
  }, [syncUser]);

  const refreshProfile = useCallback(async () => {
    if (!user) return;
    const nextProfile = await getCurrentProfile(user.id);
    setProfile(nextProfile);
  }, [user]);

  const signOut = useCallback(async () => {
    setError(null);
    try {
      await signOutCurrentSession();
      await syncUser(null);
    } catch {
      setError("退出登录失败，请稍后重试。");
      throw new Error("Sign out failed");
    }
  }, [syncUser]);

  const value = useMemo<AuthContextValue>(() => ({
    user,
    profile,
    displayName: profile?.display_name.trim() || user?.email || "用户",
    loading,
    error,
    refreshProfile,
    signOut,
    clearError: () => setError(null),
  }), [error, loading, profile, refreshProfile, signOut, user]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used inside AuthProvider");
  return context;
}
