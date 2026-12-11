import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from "react";
import { Platform } from "react-native";
import { useAuth } from "./auth-context";
import { getPendingChanges, getPendingStatusChanges, syncPendingChanges, syncPendingStatusChanges, setLastSyncTime, getLastSyncTime } from "./offline-store";

interface SyncContextValue {
  isOnline: boolean;
  pendingCount: number;
  isSyncing: boolean;
  lastSync: string | null;
  syncNow: () => Promise<void>;
  refreshPendingCount: () => Promise<void>;
}

const SyncContext = createContext<SyncContextValue | null>(null);

export function SyncProvider({ children }: { children: React.ReactNode }) {
  const { activeProfile } = useAuth();
  const profileId = activeProfile?.id ?? null;
  const [isOnline, setIsOnline] = useState(true);
  const onlineRef = useRef(true);
  const [pendingCount, setPendingCount] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const syncingRef = useRef(false);
  const pendingCountRef = useRef(0);
  // A backlog loaded when a profile is unlocked waits for the next connectivity check.
  const deferAutoSyncRef = useRef(true);
  pendingCountRef.current = pendingCount;

  const loadPendingCount = useCallback(async () => {
    const changes = await getPendingChanges();
    const statusChanges = await getPendingStatusChanges();
    setPendingCount(changes.filter((c) => !c.synced).length + statusChanges.length);
  }, []);

  const refreshPendingCount = useCallback(async () => {
    deferAutoSyncRef.current = false;
    await loadPendingCount();
  }, [loadPendingCount]);

  const syncNow = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setIsSyncing(true);
    try {
      await syncPendingChanges();
      await syncPendingStatusChanges();
      await setLastSyncTime();
      const time = await getLastSyncTime();
      setLastSync(time);
      await refreshPendingCount();
    } catch { /* ignore */ } finally {
      setIsSyncing(false);
      syncingRef.current = false;
    }
  }, [refreshPendingCount]);
  const syncNowRef = useRef(syncNow);
  syncNowRef.current = syncNow;

  // Check connectivity
  useEffect(() => {
    let interval: ReturnType<typeof setInterval>;
    const check = async () => {
      await probe();
      if (onlineRef.current && pendingCountRef.current > 0 && !syncingRef.current) syncNowRef.current();
    };
    const probe = async () => {
      try {
        if (Platform.OS === "web") { setOnline(navigator.onLine); return; }
        // Simple connectivity check without netinfo
        try {
          const resp = await fetch("https://clients3.google.com/generate_204", { method: "HEAD" });
          setOnline(resp.ok || resp.status === 204);
        } catch { setOnline(false); }
      } catch { setOnline(true); }
    };
    const setOnline = (value: boolean) => { onlineRef.current = value; setIsOnline(value); };
    probe();
    interval = setInterval(check, 15000);
    return () => clearInterval(interval);
  }, []);

  // Auto-sync when online and pending
  useEffect(() => {
    if (deferAutoSyncRef.current) return;
    if (isOnline && pendingCount > 0 && !syncingRef.current) syncNow();
  }, [isOnline, pendingCount, syncNow]);

  // Load the active profile's state whenever the profile changes
  useEffect(() => {
    deferAutoSyncRef.current = true;
    setPendingCount(0);
    setLastSync(null);
    loadPendingCount();
    getLastSyncTime().then(setLastSync);
  }, [loadPendingCount, profileId]);

  return (
    <SyncContext.Provider value={{ isOnline, pendingCount, isSyncing, lastSync, syncNow, refreshPendingCount }}>
      {children}
    </SyncContext.Provider>
  );
}

export function useSync() {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error("useSync must be used within SyncProvider");
  return ctx;
}
