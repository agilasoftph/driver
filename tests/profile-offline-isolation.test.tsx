import React, { useEffect } from "react";
import TestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriverProfile, PendingChange, RunSheet, RunSheetBundle, TransportLeg } from "@/lib/types";

const router = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
};
const searchParams: { legId?: string; id?: string } = {};

vi.mock("react-native", () => {
  const ReactLib = require("react") as typeof import("react");
  const passthrough = ({ children }: { children?: React.ReactNode }) => children ?? null;
  function FlatList({
    data,
    renderItem,
    keyExtractor,
    ListHeaderComponent,
    ListFooterComponent,
    ListEmptyComponent,
  }: {
    data?: unknown[];
    renderItem: (info: { item: unknown; index: number }) => React.ReactNode;
    keyExtractor?: (item: unknown, index: number) => string;
    ListHeaderComponent?: React.ReactNode | (() => React.ReactNode);
    ListFooterComponent?: React.ReactNode | (() => React.ReactNode);
    ListEmptyComponent?: React.ReactNode | (() => React.ReactNode);
  }) {
    const header = typeof ListHeaderComponent === "function" ? ListHeaderComponent() : ListHeaderComponent;
    const footer = typeof ListFooterComponent === "function" ? ListFooterComponent() : ListFooterComponent;
    const rows = data ?? [];
    const empty = rows.length === 0
      ? (typeof ListEmptyComponent === "function" ? ListEmptyComponent() : ListEmptyComponent)
      : null;
    return ReactLib.createElement(
      ReactLib.Fragment,
      null,
      header,
      rows.map((item, index) => ReactLib.createElement(
        ReactLib.Fragment,
        { key: keyExtractor ? keyExtractor(item, index) : String(index) },
        renderItem({ item, index }),
      )),
      empty,
      footer,
    );
  }
  return {
    Platform: { OS: "ios", select: (options: { ios?: unknown; default?: unknown }) => options.ios ?? options.default },
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
    View: passthrough,
    Text: passthrough,
    ScrollView: passthrough,
    TouchableOpacity: passthrough,
    TextInput: passthrough,
    ActivityIndicator: () => null,
    RefreshControl: () => null,
    StatusBar: () => null,
    FlatList,
    Alert: { alert: vi.fn() },
    Linking: { openURL: vi.fn(() => Promise.resolve()) },
  };
});

vi.mock("expo-router", () => ({
  useRouter: () => router,
  useLocalSearchParams: () => searchParams,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@expo/vector-icons/MaterialIcons", () => ({
  default: () => null,
}));

vi.mock("expo-location", () => ({
  requestForegroundPermissionsAsync: vi.fn(() => Promise.resolve({ status: "granted" })),
  getCurrentPositionAsync: vi.fn(() => Promise.resolve({ coords: { latitude: 0, longitude: 0, accuracy: 1 } })),
  hasServicesEnabledAsync: vi.fn(() => Promise.resolve(true)),
  Accuracy: { High: 4 },
}));

vi.mock("expo-local-authentication", () => ({
  hasHardwareAsync: vi.fn(() => Promise.resolve(false)),
  isEnrolledAsync: vi.fn(() => Promise.resolve(false)),
  authenticateAsync: vi.fn(() => Promise.resolve({ success: false })),
}));

vi.mock("@/lib/shift-log", () => ({
  useShiftLog: () => ({
    isClocked: false,
    elapsedMs: 0,
    clockIn: async () => {},
    clockOut: async () => {},
  }),
  formatDurationShort: () => "0:00",
}));

import { AuthProvider, useAuth } from "@/lib/auth-context";
import { CurrentJobProvider, useCurrentJob } from "@/lib/current-job";
import {
  addPendingChange,
  addPendingStatusChange,
  applyLocalChange,
  applyLocalStatusChange,
  cacheBundle,
  cacheRunSheets,
  getCachedBundle,
  getCachedRunSheets,
  getPendingChanges,
  getPendingStatusChanges,
  refreshBundle,
  refreshRunSheets,
  removePendingChange,
  removePendingStatusChange,
} from "@/lib/offline-store";
import { SyncProvider, useSync } from "@/lib/sync-context";
import CurrentJobTab from "@/app/(tabs)/index";
import RunSheetsTab from "@/app/(tabs)/run-sheets";
import LegDetailScreen from "@/app/leg/[legId]";
import RunSheetDetailScreen from "@/app/run-sheet/[id]";

const PROFILE_A_ORIGIN = "https://company-a.example";
const PROFILE_B_ORIGIN = "https://company-b.example";
const DROP_ADDRESS = "12 Example Street";
const CARGO = "Sample crates";
const DROP_NOTES = "Leave at dock";
const DROP_SIGNATURE = "signature-placeholder-drop";
const ROUTE_A = "Warehouse to 12 Example Street";

type RecordedRequest = { url: string; method: string; body: string | null };
type FetchRule = (url: string, method: string) => Response | Promise<Response>;

const requests: RecordedRequest[] = [];
let fetchRule: FetchRule = () => new Response("no", { status: 500, statusText: "Error" });
let renderer: TestRenderer.ReactTestRenderer | null = null;

type AuthApi = ReturnType<typeof useAuth>;
type JobApi = ReturnType<typeof useCurrentJob>;
type SyncApi = ReturnType<typeof useSync>;

let authApi: AuthApi | null = null;
let jobApi: JobApi | null = null;
let syncApi: SyncApi | null = null;

function profile(id: string, siteUrl: string, driverId: string): DriverProfile {
  return {
    id,
    siteUrl,
    apiKey: `placeholder-key-${id}`,
    apiSecret: `placeholder-secret-${id}`,
    userName: `${id}@example.com`,
    fullName: `Driver ${id}`,
    driverName: `Driver ${id}`,
    driverId,
    avatarColor: "#3478C6",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const profileA = profile("profile-a", PROFILE_A_ORIGIN, "driver-a");
const profileB = profile("profile-b", PROFILE_B_ORIGIN, "driver-b");

function sheet(name: string, driverId: string, route: string): RunSheet {
  return {
    name,
    status: "In-Progress",
    driver: driverId,
    driver_name: driverId,
    posting_date: "2026-12-01",
    route,
    vehicle: "VAN-1",
    modified: "2026-12-01 00:00:00",
  };
}

function leg(name: string, parent: string): TransportLeg {
  return {
    name,
    parent,
    idx: 1,
    status: "Pending",
    facility_from: "1 Warehouse Road",
    facility_to: DROP_ADDRESS,
    pick_address: "1 Warehouse Road",
    drop_address: DROP_ADDRESS,
    cargo_description: CARGO,
    pick_notes: "Dock 4",
    drop_notes: DROP_NOTES,
    pick_signature: "signature-placeholder-pick",
    drop_signature: DROP_SIGNATURE,
    pick_signed_by: "Alex Example",
    drop_signed_by: "Sam Example",
  };
}

function bundleFor(name: string, driverId: string, route: string, legName: string): RunSheetBundle {
  return { doc: sheet(name, driverId, route), legs: [leg(legName, name)] };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function AuthProbe() {
  const auth = useAuth();
  useEffect(() => {
    authApi = auth;
  });
  return null;
}

function JobProbe() {
  const job = useCurrentJob();
  useEffect(() => {
    jobApi = job;
  });
  return null;
}

function SyncProbe() {
  const sync = useSync();
  useEffect(() => {
    syncApi = sync;
  });
  return null;
}

function Harness({
  syncOn,
  screen,
}: {
  syncOn: boolean;
  screen: "none" | "job" | "sheets" | "leg" | "detail";
}) {
  const screenNode = screen === "job" ? <CurrentJobTab />
    : screen === "sheets" ? <RunSheetsTab />
    : screen === "leg" ? <LegDetailScreen />
    : screen === "detail" ? <RunSheetDetailScreen />
    : null;
  return (
    <AuthProvider>
      <AuthProbe />
      <CurrentJobProvider>
        <JobProbe />
        {syncOn ? (
          <SyncProvider>
            <SyncProbe />
            {screenNode}
          </SyncProvider>
        ) : null}
      </CurrentJobProvider>
    </AuthProvider>
  );
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderHarness(props: { syncOn: boolean; screen: "none" | "job" | "sheets" | "leg" | "detail" }) {
  await act(async () => {
    if (renderer) renderer.update(<Harness {...props} />);
    else renderer = TestRenderer.create(<Harness {...props} />);
  });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await settle();
  }
}

function visibleText(): string {
  if (!renderer) return "";
  const parts: string[] = [];
  renderer.root.findAll(() => true).forEach((node) => {
    for (const child of node.children) {
      if (typeof child === "string" || typeof child === "number") parts.push(String(child));
    }
    for (const value of Object.values(node.props ?? {})) {
      if (typeof value === "string") parts.push(value);
    }
  });
  return parts.join("\n");
}

function requestsTo(origin: string): RecordedRequest[] {
  return requests.filter((request) => request.url.startsWith(origin));
}

async function unlock(profileToUnlock: DriverProfile) {
  await act(async () => {
    authApi?.unlockProfile(profileToUnlock);
  });
  await settle();
}

async function lock() {
  await act(async () => {
    authApi?.lockProfile();
  });
  await settle();
}

describe("profile offline cache isolation", () => {
  beforeEach(async () => {
    requests.length = 0;
    searchParams.legId = undefined;
    searchParams.id = undefined;
    authApi = null;
    jobApi = null;
    syncApi = null;
    window.localStorage.clear();
    fetchRule = () => new Response("no", { status: 500, statusText: "Error" });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? init.body : null;
      requests.push({ url, method, body });
      if (url.includes("clients3.google.com")) return new Response(null, { status: 204 });
      return fetchRule(url, method);
    }));
    await renderHarness({ syncOn: false, screen: "none" });
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
    }
    renderer = null;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("keeps run sheets, leg bundles, pending queues, and the current job with the profile that stored them", async () => {
    await unlock(profileA);
    await cacheRunSheets([sheet("RS-A", profileA.driverId, ROUTE_A)]);
    await cacheBundle("RS-A", bundleFor("RS-A", profileA.driverId, ROUTE_A, "LEG-A"));
    await addPendingChange({
      id: "change-a",
      legName: "LEG-A",
      runSheetName: "RS-A",
      timestamp: "2026-12-01T00:00:00.000Z",
      changes: { drop_notes: DROP_NOTES, drop_signature: DROP_SIGNATURE, drop_address: DROP_ADDRESS },
      synced: false,
    });
    await addPendingStatusChange({
      runSheetName: "RS-A",
      status: "Hold",
      timestamp: "2026-12-01T00:00:00.000Z",
    });
    await act(async () => {
      await jobApi?.setCurrentJob("RS-A");
    });

    await lock();
    await unlock(profileB);

    expect.soft(jobApi?.currentJobId).not.toBe("RS-A");
    const sheetsForB = await getCachedRunSheets();
    expect.soft(sheetsForB.map((item) => item.name)).not.toContain("RS-A");
    const leakedBundle = await getCachedBundle("RS-A");
    expect.soft(leakedBundle).toBeNull();
    expect.soft(leakedBundle?.legs[0]?.drop_address).not.toBe(DROP_ADDRESS);
    expect.soft(leakedBundle?.legs[0]?.cargo_description).not.toBe(CARGO);
    expect.soft(leakedBundle?.legs[0]?.drop_notes).not.toBe(DROP_NOTES);
    expect.soft(leakedBundle?.legs[0]?.drop_signature).not.toBe(DROP_SIGNATURE);
    expect.soft((await getPendingChanges()).map((change) => change.legName)).not.toContain("LEG-A");
    expect.soft((await getPendingStatusChanges()).map((change) => change.runSheetName)).not.toContain("RS-A");

    await act(async () => {
      renderer?.unmount();
      renderer = null;
    });
    await renderHarness({ syncOn: false, screen: "none" });
    await unlock(profileB);
    expect(jobApi?.currentJobId).not.toBe("RS-A");

    await lock();
    await unlock(profileA);
    expect(jobApi?.currentJobId).toBe("RS-A");
    expect((await getCachedRunSheets()).map((item) => item.route)).toContain(ROUTE_A);
    const restored = await getCachedBundle("RS-A");
    expect(restored?.legs[0]?.drop_address).toBe(DROP_ADDRESS);
    expect(restored?.legs[0]?.cargo_description).toBe(CARGO);
    expect(restored?.legs[0]?.drop_notes).toBe(DROP_NOTES);
    expect(restored?.legs[0]?.drop_signature).toBe(DROP_SIGNATURE);
    expect((await getPendingChanges()).map((change) => change.id)).toContain("change-a");
    expect((await getPendingStatusChanges()).map((change) => change.runSheetName)).toContain("RS-A");
  });

  it("does not show another profile's stops on the current job, run sheet, leg, or run sheet detail screens", async () => {
    await unlock(profileA);
    await cacheRunSheets([sheet("RS-A", profileA.driverId, ROUTE_A)]);
    await cacheBundle("RS-A", bundleFor("RS-A", profileA.driverId, ROUTE_A, "LEG-A"));
    await act(async () => {
      await jobApi?.setCurrentJob("RS-A");
    });
    await lock();
    await unlock(profileB);

    searchParams.legId = "LEG-A";
    await renderHarness({ syncOn: true, screen: "leg" });
    const legText = visibleText();
    expect.soft(legText).not.toContain(DROP_ADDRESS);
    expect.soft(legText).not.toContain(DROP_NOTES);
    expect.soft(legText).not.toContain(DROP_SIGNATURE);
    expect.soft(legText).not.toContain("View Signature");
    expect.soft(legText).not.toContain(CARGO);
    expect.soft(legText).toContain("Leg not found");

    searchParams.id = "RS-A";
    await renderHarness({ syncOn: true, screen: "detail" });
    expect.soft(visibleText()).not.toContain(DROP_ADDRESS);
    expect.soft(visibleText()).not.toContain(CARGO);

    await renderHarness({ syncOn: true, screen: "sheets" });
    expect.soft(visibleText()).not.toContain(ROUTE_A);
    expect.soft(visibleText()).not.toContain("RS-A");

    await renderHarness({ syncOn: true, screen: "job" });
    expect.soft(visibleText()).not.toContain(DROP_ADDRESS);
    expect.soft(visibleText()).not.toContain(CARGO);
    expect.soft(jobApi?.currentJobId).not.toBe("RS-A");
  });

  it("syncs queued leg, photo, and status updates only for the active profile's own server", async () => {
    await unlock(profileA);
    const queuedByA: PendingChange = {
      id: "change-a",
      legName: "LEG-A",
      runSheetName: "RS-A",
      timestamp: "2026-12-01T00:00:00.000Z",
      changes: {
        drop_notes: DROP_NOTES,
        drop_signature: DROP_SIGNATURE,
        cargo_description: CARGO,
      },
      photoUri: "file:///pod/delivery.jpg",
      photoType: "drop",
      synced: false,
    };
    await addPendingChange(queuedByA);
    await addPendingStatusChange({
      runSheetName: "RS-A",
      status: "Hold",
      timestamp: "2026-12-01T00:00:00.000Z",
    });
    await lock();
    await unlock(profileB);
    await addPendingChange({
      id: "change-b",
      legName: "LEG-B",
      runSheetName: "RS-B",
      timestamp: "2026-12-01T01:00:00.000Z",
      changes: { drop_notes: "B note" },
      synced: false,
    });
    await addPendingStatusChange({
      runSheetName: "RS-B",
      status: "Completed",
      timestamp: "2026-12-01T01:00:00.000Z",
    });

    requests.length = 0;
    fetchRule = (url, method) => {
      if (method === "GET") return new Response("no", { status: 500, statusText: "Error" });
      return jsonResponse({ data: {}, message: { file_url: "/files/pod.jpg" } });
    };
    await renderHarness({ syncOn: true, screen: "none" });
    await act(async () => {
      await syncApi?.syncNow();
    });
    await settle();

    const sentToB = requestsTo(PROFILE_B_ORIGIN).filter((request) => request.method !== "GET");
    expect.soft(sentToB.some((request) => request.url.includes("upload_file"))).toBe(false);
    expect.soft(sentToB.some((request) => request.url.includes("LEG-A") || request.url.includes("RS-A"))).toBe(false);
    expect.soft(sentToB.some((request) => (request.body ?? "").includes(DROP_NOTES) || (request.body ?? "").includes(DROP_SIGNATURE) || (request.body ?? "").includes(CARGO))).toBe(false);
    expect(sentToB.some((request) => request.url.includes("LEG-B"))).toBe(true);
    expect(sentToB.some((request) => request.url.includes("RS-B"))).toBe(true);

    await lock();
    await unlock(profileA);
    expect((await getPendingChanges()).map((change) => change.id)).toContain("change-a");
    expect((await getPendingChanges()).find((change) => change.id === "change-a")?.synced).toBe(false);
    expect((await getPendingStatusChanges()).map((change) => change.runSheetName)).toContain("RS-A");

    requests.length = 0;
    await act(async () => {
      await syncApi?.syncNow();
    });
    await settle();
    const sentToA = requestsTo(PROFILE_A_ORIGIN).filter((request) => request.method !== "GET");
    expect(sentToA.some((request) => request.url.includes("LEG-A"))).toBe(true);
    expect(sentToA.some((request) => request.url.includes("RS-A"))).toBe(true);
    expect(requestsTo(PROFILE_B_ORIGIN).some((request) => request.url.includes("LEG-A") || request.url.includes("RS-A"))).toBe(false);
    expect(await getPendingChanges()).toEqual([]);
    expect(await getPendingStatusChanges()).toEqual([]);
  });

  it("marks a queued update synced only after the active profile's own server accepts it", async () => {
    await unlock(profileA);
    await addPendingChange({
      id: "change-a",
      legName: "LEG-A",
      runSheetName: "RS-A",
      timestamp: "2026-12-01T00:00:00.000Z",
      changes: { drop_notes: DROP_NOTES },
      synced: false,
    });
    await lock();
    await unlock(profileB);

    let ownerWrites = 0;
    fetchRule = (url, method) => {
      if (method === "GET") return new Response("no", { status: 500, statusText: "Error" });
      if (url.startsWith(PROFILE_A_ORIGIN)) {
        ownerWrites += 1;
        if (ownerWrites === 1) return new Response("no", { status: 500, statusText: "Error" });
      }
      return jsonResponse({ data: {} });
    };

    await renderHarness({ syncOn: true, screen: "none" });
    await act(async () => {
      await syncApi?.syncNow();
    });
    await settle();
    expect(requestsTo(PROFILE_B_ORIGIN).some((request) => request.url.includes("LEG-A"))).toBe(false);

    await lock();
    await unlock(profileA);
    expect((await getPendingChanges()).some((change) => change.id === "change-a" && !change.synced)).toBe(true);

    await act(async () => {
      await syncApi?.syncNow();
    });
    await settle();
    expect((await getPendingChanges()).some((change) => change.id === "change-a" && !change.synced)).toBe(true);
    expect(requestsTo(PROFILE_A_ORIGIN).some((request) => request.method === "PUT" && request.url.includes("LEG-A"))).toBe(true);

    await act(async () => {
      await syncApi?.syncNow();
    });
    await settle();
    expect(await getPendingChanges()).toEqual([]);
    const accepted = requestsTo(PROFILE_A_ORIGIN).filter((request) => request.method === "PUT" && request.url.includes("LEG-A"));
    expect(accepted.length).toBeGreaterThan(0);
    expect(accepted.every((request) => request.url.startsWith(PROFILE_A_ORIGIN))).toBe(true);
  });

  it("does not let one profile's refresh or local edit replace another profile's cache", async () => {
    await unlock(profileA);
    await cacheRunSheets([sheet("RS-A", profileA.driverId, ROUTE_A)]);
    await cacheBundle("RS-A", bundleFor("RS-A", profileA.driverId, ROUTE_A, "LEG-A"));
    await addPendingChange({
      id: "change-a",
      legName: "LEG-A",
      runSheetName: "RS-A",
      timestamp: "2026-12-01T00:00:00.000Z",
      changes: { drop_notes: DROP_NOTES },
      synced: false,
    });
    await addPendingStatusChange({
      runSheetName: "RS-A",
      status: "Hold",
      timestamp: "2026-12-01T00:00:00.000Z",
    });
    await lock();
    await unlock(profileB);

    fetchRule = (url, method) => {
      if (method !== "GET" || !url.startsWith(PROFILE_B_ORIGIN)) {
        return new Response("no", { status: 500, statusText: "Error" });
      }
      if (url.includes("/api/resource/Transport Leg")) {
        return jsonResponse({
          data: [{
            name: "LEG-B",
            parent: "RS-B",
            idx: 1,
            status: "Pending",
            cargo_description: "B server cargo",
            drop_address: "9 Other Road",
          }],
        });
      }
      if (url.includes("/api/resource/Transport Run Sheet/RS-A") || url.includes("/api/resource/Transport Run Sheet/RS-B")) {
        return jsonResponse({
          data: {
            name: url.includes("RS-B") ? "RS-B" : "RS-A",
            status: "Draft",
            driver: profileB.driverId,
            driver_name: "Driver B",
            posting_date: "2026-12-02",
            route: "B only route",
            vehicle: "",
            modified: "",
          },
        });
      }
      return jsonResponse({
        data: [{
          name: "RS-B",
          status: "Draft",
          driver: profileB.driverId,
          driver_name: "Driver B",
          posting_date: "2026-12-02",
          route: "B only route",
          vehicle: "",
          modified: "",
        }],
      });
    };

    await refreshRunSheets(profileB.driverId);
    await refreshBundle("RS-B");
    await applyLocalChange("RS-A", "LEG-A", { drop_notes: "tampered by B", drop_address: "tampered address" });
    await applyLocalStatusChange("RS-A", "Cancelled");
    await removePendingChange("change-a");
    await removePendingStatusChange("RS-A");

    await lock();
    await unlock(profileA);
    const sheets = await getCachedRunSheets();
    expect.soft(sheets.map((item) => item.name)).toContain("RS-A");
    expect.soft(sheets.find((item) => item.name === "RS-A")?.route).toBe(ROUTE_A);
    expect.soft(sheets.find((item) => item.name === "RS-A")?.status).toBe("In-Progress");
    const restored = await getCachedBundle("RS-A");
    expect.soft(restored?.legs[0]?.drop_notes).toBe(DROP_NOTES);
    expect.soft(restored?.legs[0]?.drop_address).toBe(DROP_ADDRESS);
    expect.soft(restored?.legs[0]?.cargo_description).toBe(CARGO);
    expect.soft(restored?.doc.status).not.toBe("Cancelled");
    expect.soft((await getPendingChanges()).map((change) => change.id)).toContain("change-a");
    expect.soft((await getPendingStatusChanges()).map((change) => change.runSheetName)).toContain("RS-A");
  });
});
