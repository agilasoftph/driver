import "@/global.css";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, useState, useCallback, type ReactNode } from "react";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import "react-native-reanimated";
import { Platform, View } from "react-native";
import "@/lib/_core/nativewind-pressable";
import { ThemeProvider } from "@/lib/theme-provider";
import {
  SafeAreaFrameContext,
  SafeAreaInsetsContext,
  SafeAreaProvider,
  initialWindowMetrics,
} from "react-native-safe-area-context";
import type { EdgeInsets, Metrics, Rect } from "react-native-safe-area-context";
import { initManusRuntime, subscribeSafeAreaInsets } from "@/lib/_core/manus-runtime";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { SyncProvider } from "@/lib/sync-context";
import { CurrentJobProvider } from "@/lib/current-job";
import { SessionTimeoutProvider, useSessionTimeout } from "@/lib/session-timeout";
import { LiveLocationProvider } from "@/lib/live-location";
import { GeofenceProvider } from "@/lib/geofence";
import { ShiftLogProvider } from "@/lib/shift-log";

const DEFAULT_WEB_INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const DEFAULT_WEB_FRAME: Rect = { x: 0, y: 0, width: 0, height: 0 };

function SessionActivityBoundary({ children }: { children: ReactNode }) {
  const { isUnlocked } = useAuth();
  const { resetTimer } = useSessionTimeout();
  const onActivity = useCallback(() => {
    if (isUnlocked) resetTimer();
    return false;
  }, [isUnlocked, resetTimer]);
  return (
    <View style={{ flex: 1 }} onStartShouldSetResponderCapture={onActivity}>
      {children}
    </View>
  );
}

export default function RootLayout() {
  const initialInsets = initialWindowMetrics?.insets ?? DEFAULT_WEB_INSETS;
  const initialFrame = initialWindowMetrics?.frame ?? DEFAULT_WEB_FRAME;

  const [insets, setInsets] = useState<EdgeInsets>(initialInsets);
  const [frame, setFrame] = useState<Rect>(initialFrame);

  useEffect(() => { initManusRuntime(); }, []);

  const handleSafeAreaUpdate = useCallback((metrics: Metrics) => {
    setInsets(metrics.insets);
    setFrame(metrics.frame);
  }, []);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const unsubscribe = subscribeSafeAreaInsets(handleSafeAreaUpdate);
    return () => unsubscribe();
  }, [handleSafeAreaUpdate]);

  const providerInitialMetrics = useMemo(() => {
    const metrics = initialWindowMetrics ?? { insets: initialInsets, frame: initialFrame };
    return {
      ...metrics,
      insets: {
        ...metrics.insets,
        top: Math.max(metrics.insets.top, 16),
        bottom: Math.max(metrics.insets.bottom, 12),
      },
    };
  }, [initialInsets, initialFrame]);

  const content = (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <AuthProvider>
        <SessionTimeoutProvider>
          <SessionActivityBoundary>
          <SyncProvider>
            <CurrentJobProvider>
              <LiveLocationProvider>
                <GeofenceProvider>
                  <ShiftLogProvider>
                    {/* ALL routes always registered - never conditional */}
                    <Stack screenOptions={{ headerShown: false }}>
                      <Stack.Screen name="index" />
                      <Stack.Screen name="profile-picker" />
                      <Stack.Screen name="login" />
                      <Stack.Screen name="(tabs)" />
                      <Stack.Screen name="run-sheet/[id]" />
                      <Stack.Screen name="leg/[legId]" />
                      <Stack.Screen name="signature-modal" options={{ presentation: "modal" }} />
                      <Stack.Screen name="barcode-scanner" options={{ presentation: "modal" }} />
                    </Stack>
                    <StatusBar style="auto" />
                  </ShiftLogProvider>
                </GeofenceProvider>
              </LiveLocationProvider>
            </CurrentJobProvider>
          </SyncProvider>
          </SessionActivityBoundary>
        </SessionTimeoutProvider>
      </AuthProvider>
    </GestureHandlerRootView>
  );

  const shouldOverrideSafeArea = Platform.OS === "web";

  if (shouldOverrideSafeArea) {
    return (
      <ThemeProvider>
        <SafeAreaProvider initialMetrics={providerInitialMetrics}>
          <SafeAreaFrameContext.Provider value={frame}>
            <SafeAreaInsetsContext.Provider value={insets}>
              {content}
            </SafeAreaInsetsContext.Provider>
          </SafeAreaFrameContext.Provider>
        </SafeAreaProvider>
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider>
      <SafeAreaProvider initialMetrics={providerInitialMetrics}>{content}</SafeAreaProvider>
    </ThemeProvider>
  );
}
