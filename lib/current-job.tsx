import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from "react";
import { useAuth } from "./auth-context";
import { getStoredCurrentJob, setStoredCurrentJob } from "./offline-store";

interface CurrentJobContextValue {
  currentJobId: string | null;
  setCurrentJob: (id: string | null) => Promise<void>;
}

const CurrentJobContext = createContext<CurrentJobContextValue | null>(null);

export function CurrentJobProvider({ children }: { children: React.ReactNode }) {
  const { activeProfile } = useAuth();
  const profileId = activeProfile?.id ?? null;
  const [job, setJob] = useState<{ profileId: string | null; id: string | null }>({ profileId: null, id: null });
  const profileRef = useRef<string | null>(profileId);
  profileRef.current = profileId;

  useEffect(() => {
    setJob({ profileId, id: null });
    if (!profileId) return;
    getStoredCurrentJob(profileId).then((id) => {
      if (profileRef.current === profileId) setJob({ profileId, id });
    });
  }, [profileId]);

  const setCurrentJob = useCallback(async (id: string | null) => {
    if (!profileId) return;
    if (profileRef.current === profileId) setJob({ profileId, id });
    await setStoredCurrentJob(profileId, id);
  }, [profileId]);

  const currentJobId = job.profileId === profileId ? job.id : null;

  return (
    <CurrentJobContext.Provider value={{ currentJobId, setCurrentJob }}>
      {children}
    </CurrentJobContext.Provider>
  );
}

export function useCurrentJob() {
  const ctx = useContext(CurrentJobContext);
  if (!ctx) throw new Error("useCurrentJob must be used within CurrentJobProvider");
  return ctx;
}
