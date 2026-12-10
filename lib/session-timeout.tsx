import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState } from "react-native";
import { router } from "expo-router";
import { useAuth } from "./auth-context";

const TIMEOUT_KEY = "session_timeout_minutes";
export const TIMEOUT_OPTIONS = [5, 10, 15, 30, 60, 0];

interface SessionTimeoutContextValue {
  timeoutMinutes: number;
  setTimeoutMinutes: (m: number) => Promise<void>;
  isTimedOut: boolean;
  resetTimer: () => void;
  markTimedOut: () => void;
}

const SessionTimeoutContext = createContext<SessionTimeoutContextValue | null>(null);

export function SessionTimeoutProvider({ children }: { children: React.ReactNode }) {
  const { isUnlocked, lockProfile } = useAuth();
  const [timeoutMinutes, setTimeoutMinutesState] = useState(15);
  const [isTimedOut, setIsTimedOut] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastActiveRef = useRef(Date.now());
  const unlockedRef = useRef(isUnlocked);
  unlockedRef.current = isUnlocked;

  useEffect(() => {
    AsyncStorage.getItem(TIMEOUT_KEY).then((v) => { if (v) setTimeoutMinutesState(parseInt(v, 10)); });
  }, []);

  const setTimeoutMinutes = useCallback(async (m: number) => {
    setTimeoutMinutesState(m);
    await AsyncStorage.setItem(TIMEOUT_KEY, String(m));
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const expireSession = useCallback(() => {
    clearTimer();
    setIsTimedOut(true);
    lockProfile();
    router.replace("/profile-picker");
  }, [clearTimer, lockProfile]);

  const resetTimer = useCallback(() => {
    lastActiveRef.current = Date.now();
    setIsTimedOut(false);
    clearTimer();
    if (timeoutMinutes > 0) {
      timerRef.current = setTimeout(expireSession, timeoutMinutes * 60 * 1000);
    }
  }, [timeoutMinutes, clearTimer, expireSession]);

  const markTimedOut = useCallback(() => expireSession(), [expireSession]);

  useEffect(() => {
    if (!isUnlocked) clearTimer();
  }, [isUnlocked, clearTimer]);

  useEffect(() => {
    if (unlockedRef.current) resetTimer();
    // Restart only when the interval itself changes, not on every resetTimer identity change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeoutMinutes]);

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active" && timeoutMinutes > 0 && unlockedRef.current) {
        const elapsed = Date.now() - lastActiveRef.current;
        if (elapsed > timeoutMinutes * 60 * 1000) expireSession();
        else resetTimer();
      }
    });
    return () => sub.remove();
  }, [timeoutMinutes, resetTimer, expireSession]);

  return (
    <SessionTimeoutContext.Provider value={{ timeoutMinutes, setTimeoutMinutes, isTimedOut, resetTimer, markTimedOut }}>
      {children}
    </SessionTimeoutContext.Provider>
  );
}

export function useSessionTimeout() {
  const ctx = useContext(SessionTimeoutContext);
  if (!ctx) throw new Error("useSessionTimeout must be used within SessionTimeoutProvider");
  return ctx;
}
