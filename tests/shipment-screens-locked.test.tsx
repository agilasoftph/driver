/**
 * Shipment screens must not show cached jobs while the profile is locked.
 *
 * These tests fail while that gap is present. They pass once every shipment
 * screen redirects to the profile picker without reading the shipment cache,
 * discards a read that was already in flight when the profile locks, and
 * locking the profile removes plaintext shipment records from storage.
 *
 * Signature capture and barcode scanning do not load the shipment cache, so
 * they are not covered here.
 */
import React, { useEffect, useRef } from "react";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { DriverProfile, RunSheet, RunSheetBundle } from "../lib/types";

/**
 * localStorage shape used by AsyncStorage 2.2.0 (src/AsyncStorage.ts):
 * getItem, setItem, removeItem, clear, key, and length.
 */
function createMemoryLocalStorage() {
  const values = new Map<string, string>();
  const order: string[] = [];
  return {
    getItem(key: string) {
      return values.has(key) ? values.get(key)! : null;
    },
    setItem(key: string, value: string) {
      if (!values.has(key)) order.push(key);
      values.set(key, String(value));
    },
    removeItem(key: string) {
      values.delete(key);
      const index = order.indexOf(key);
      if (index >= 0) order.splice(index, 1);
    },
    clear() {
      values.clear();
      order.length = 0;
    },
    key(index: number) {
      return order[index] ?? null;
    },
    get length() {
      return order.length;
    },
    dump() {
      return Object.fromEntries(values.entries());
    },
  };
}

const memoryStorage = createMemoryLocalStorage();
const h = vi.hoisted(() => ({
  router: {
    replace: vi.fn(),
    push: vi.fn(),
    back: vi.fn(),
  },
  routeParams: {} as Record<string, string>,
}));
const fetchMock = vi.fn(async (_url: string) => {
  throw new Error("offline");
});

const isShipmentKey = (key: string) => key === "offline_run_sheets" || key.startsWith("offline_bundle_");

const originalGetItem = AsyncStorage.getItem.bind(AsyncStorage);
const originalGetAllKeys = AsyncStorage.getAllKeys.bind(AsyncStorage);

let shipmentGate: Promise<void> | null = null;
let releaseShipmentGate: (() => void) | null = null;
const shipmentReads: string[] = [];
let getAllKeysCalls = 0;

function holdShipmentReads() {
  shipmentGate = new Promise<void>((resolve) => {
    releaseShipmentGate = resolve;
  });
}

function releaseShipmentReads() {
  const release = releaseShipmentGate;
  shipmentGate = null;
  releaseShipmentGate = null;
  release?.();
}

function installStorageSpies() {
  AsyncStorage.getItem = ((key: string, callback?: (error?: Error | null, result?: string | null) => void) => {
    shipmentReads.push(key);
    const read = () => originalGetItem(key, callback);
    if (shipmentGate && isShipmentKey(key)) return shipmentGate.then(() => read());
    return read();
  }) as typeof AsyncStorage.getItem;

  AsyncStorage.getAllKeys = ((callback?: (error?: Error | null, keys?: readonly string[]) => void) => {
    getAllKeysCalls += 1;
    return originalGetAllKeys(callback);
  }) as typeof AsyncStorage.getAllKeys;
}

vi.mock("react-native", () => {
  const React = require("react");
  const host = (type: string) =>
    React.forwardRef((props: Record<string, unknown>, ref: unknown) =>
      React.createElement(type, { ...props, ref }, props.children as React.ReactNode),
    );
  const FlatList = ({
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
  }) => {
    const header =
      typeof ListHeaderComponent === "function" ? ListHeaderComponent() : ListHeaderComponent;
    const footer =
      typeof ListFooterComponent === "function" ? ListFooterComponent() : ListFooterComponent;
    const empty =
      typeof ListEmptyComponent === "function" ? ListEmptyComponent() : ListEmptyComponent;
    const rows =
      data && data.length
        ? data.map((item, index) =>
            React.createElement(
              React.Fragment,
              { key: keyExtractor ? keyExtractor(item, index) : String(index) },
              renderItem({ item, index }),
            ),
          )
        : empty;
    return React.createElement("FlatList", null, header, rows, footer);
  };
  return {
    Platform: { OS: "web", select: (spec: { web?: unknown; default?: unknown }) => spec.web ?? spec.default },
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
    View: host("View"),
    Text: host("Text"),
    TextInput: host("TextInput"),
    TouchableOpacity: host("TouchableOpacity"),
    ScrollView: host("ScrollView"),
    ActivityIndicator: host("ActivityIndicator"),
    StatusBar: host("StatusBar"),
    Switch: host("Switch"),
    RefreshControl: host("RefreshControl"),
    FlatList,
    Alert: { alert: vi.fn() },
    Linking: { openURL: vi.fn(async () => undefined) },
    AppState: { addEventListener: () => ({ remove() {} }) },
  };
});

vi.mock("expo-router", () => ({
  useRouter: () => h.router,
  useLocalSearchParams: () => h.routeParams,
  Redirect: ({ href }: { href: string }) => {
    h.router.replace(href);
    return null;
  },
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@expo/vector-icons/MaterialIcons", () => {
  const React = require("react");
  return { default: (props: Record<string, unknown>) => React.createElement("MaterialIcons", props) };
});

vi.mock("expo-local-authentication", () => ({
  hasHardwareAsync: vi.fn(async () => false),
  isEnrolledAsync: vi.fn(async () => false),
  authenticateAsync: vi.fn(async () => ({ success: false })),
}));

vi.mock("expo-location", () => ({
  requestForegroundPermissionsAsync: vi.fn(async () => ({ status: "granted" })),
  getCurrentPositionAsync: vi.fn(async () => ({ coords: { latitude: 0, longitude: 0, accuracy: 1 } })),
  hasServicesEnabledAsync: vi.fn(async () => true),
  Accuracy: { High: 4 },
}));

import { configureFrappeApi } from "../lib/frappe-api";
import { AuthProvider, useAuth } from "../lib/auth-context";
import { CurrentJobProvider } from "../lib/current-job";
import { ShiftLogProvider } from "../lib/shift-log";
import { SyncProvider } from "../lib/sync-context";
import IndexRedirect from "../app/index";
import CurrentJobTab from "../app/(tabs)/index";
import RunSheetsTab from "../app/(tabs)/run-sheets";
import RunSheetDetailScreen from "../app/run-sheet/[id]";
import LegDetailScreen from "../app/leg/[legId]";

const SHEET_NAME = "RS-4401";
const LEG_NAME = "LEG-4401";
const ROUTE_NAME = "Harbour Loop";
const FACILITY = "North Wharf Depot";
const STREET = "18 Example Street";
const CARGO = "Sealed pallet of medical supplies";
const SIGNED_BY = "Casey Recipient";
const SIGNATURE = "signature-placeholder-image";

const MARKERS = [ROUTE_NAME, FACILITY, STREET, CARGO, SIGNED_BY, SIGNATURE];

const profile: DriverProfile = {
  id: "profile-1",
  siteUrl: "https://erp.example.test",
  apiKey: "placeholder-api-key",
  apiSecret: "placeholder-api-secret",
  userName: "driver.one",
  fullName: "Driver One",
  driverName: "Driver One",
  driverId: "DRV-1",
  avatarColor: "#3478C6",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const sheet: RunSheet = {
  name: SHEET_NAME,
  status: "In-Progress",
  driver: "DRV-1",
  driver_name: "Driver One",
  posting_date: "2026-04-02",
  route: ROUTE_NAME,
  vehicle: "VAN-1",
  modified: "2026-04-02 08:00:00",
};

const bundle: RunSheetBundle = {
  doc: sheet,
  legs: [
    {
      name: LEG_NAME,
      parent: SHEET_NAME,
      idx: 1,
      status: "Pending",
      facility_from: "South Gate",
      facility_to: FACILITY,
      pick_address: "4 Depot Lane",
      drop_address: STREET,
      cargo_description: CARGO,
      pick_signed_by: SIGNED_BY,
      drop_signed_by: SIGNED_BY,
      pick_signature: SIGNATURE,
      drop_signature: SIGNATURE,
      pick_notes: CARGO,
    },
  ],
};

type AuthApi = {
  isUnlocked: boolean;
  unlockProfile: (next: DriverProfile) => void;
  lockProfile: () => void;
};

let authHandle: AuthApi | null = null;

function AuthHandle() {
  const auth = useAuth();
  authHandle = {
    isUnlocked: auth.isUnlocked,
    unlockProfile: auth.unlockProfile,
    lockProfile: auth.lockProfile,
  };
  return null;
}

function Providers({ children }: { children: React.ReactNode }) {
  return (
    <AuthProvider>
      <SyncProvider>
        <CurrentJobProvider>
          <ShiftLogProvider>
            <AuthHandle />
            {children}
          </ShiftLogProvider>
        </CurrentJobProvider>
      </SyncProvider>
    </AuthProvider>
  );
}

/** Mount children on the first unlocked render and keep them mounted after a later lock. */
function ShowAfterUnlock({ children }: { children: React.ReactNode }) {
  const { isUnlocked, unlockProfile } = useAuth();
  const opened = useRef(false);
  if (isUnlocked) opened.current = true;
  useEffect(() => {
    unlockProfile(profile);
  }, [unlockProfile]);
  if (!opened.current) return null;
  return children;
}

function seedShipmentCache() {
  memoryStorage.setItem("offline_run_sheets", JSON.stringify([sheet]));
  memoryStorage.setItem(`offline_bundle_${SHEET_NAME}`, JSON.stringify(bundle));
  memoryStorage.setItem("current_job_id", SHEET_NAME);
}

function shipmentGetKeys(): string[] {
  return shipmentReads.filter((key) => isShipmentKey(key));
}

function redirectedToProfilePicker(): boolean {
  const calls = [...h.router.replace.mock.calls, ...h.router.push.mock.calls];
  return calls.some((args) => String(args[0]).includes("profile-picker"));
}

function renderedText(renderer: ReactTestRenderer): string {
  return JSON.stringify(renderer.toJSON()) ?? "";
}

async function settle(frames = 20) {
  for (let i = 0; i < frames; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

const screens: { name: string; markers: string[]; element: () => React.ReactElement; params: Record<string, string> }[] = [
  {
    name: "run sheet list",
    markers: [ROUTE_NAME, SHEET_NAME],
    element: () => <RunSheetsTab />,
    params: {},
  },
  {
    name: "current job",
    markers: [FACILITY, STREET],
    element: () => <CurrentJobTab />,
    params: {},
  },
  {
    name: "run sheet detail",
    markers: [CARGO, FACILITY],
    element: () => <RunSheetDetailScreen />,
    params: { id: SHEET_NAME },
  },
  {
    name: "leg detail",
    markers: [STREET, SIGNED_BY, "View Signature"],
    element: () => <LegDetailScreen />,
    params: { legId: LEG_NAME },
  },
];

describe("shipment screens while the profile is locked", () => {
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    memoryStorage.clear();
    shipmentReads.length = 0;
    getAllKeysCalls = 0;
    releaseShipmentReads();
    installStorageSpies();
    h.router.replace.mockClear();
    h.router.push.mockClear();
    h.router.back.mockClear();
    fetchMock.mockClear();
    vi.stubGlobal("window", { localStorage: memoryStorage });
    vi.stubGlobal("navigator", { onLine: false });
    vi.stubGlobal("fetch", fetchMock);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    configureFrappeApi(profile.siteUrl, profile.apiKey, profile.apiSecret);
    for (const key of Object.keys(h.routeParams)) delete h.routeParams[key];
    authHandle = null;
  });

  afterEach(() => {
    renderer?.unmount();
    renderer = null;
  });

  it("startup page sends a locked profile to the profile picker", async () => {
    await act(async () => {
      renderer = create(
        <Providers>
          <IndexRedirect />
        </Providers>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(redirectedToProfilePicker()).toBe(true);
    expect(shipmentGetKeys()).toEqual([]);
  });

  for (const screen of screens) {
    it(`${screen.name} does not read or render cached shipments when opened locked`, async () => {
      seedShipmentCache();
      Object.assign(h.routeParams, screen.params);

      await act(async () => {
        renderer = create(<Providers>{screen.element()}</Providers>);
      });
      await settle();

      const output = renderedText(renderer!);
      for (const marker of screen.markers) {
        expect(output).not.toContain(marker);
      }
      expect(shipmentGetKeys()).toEqual([]);
      expect(redirectedToProfilePicker()).toBe(true);
      if (screen.name === "leg detail") {
        expect(getAllKeysCalls).toBe(0);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it(`${screen.name} drops shipment data if the profile locks during the cache read`, async () => {
      seedShipmentCache();
      Object.assign(h.routeParams, screen.params);
      holdShipmentReads();

      try {
        await act(async () => {
          renderer = create(
            <Providers>
              <ShowAfterUnlock>{screen.element()}</ShowAfterUnlock>
            </Providers>,
          );
        });
        await settle();

        expect(authHandle?.isUnlocked).toBe(true);
        expect(shipmentGetKeys().length).toBeGreaterThan(0);

        const readsBeforeLock = shipmentGetKeys().length;
        await act(async () => {
          authHandle?.lockProfile();
        });

        await act(async () => {
          releaseShipmentReads();
          await Promise.resolve();
          await Promise.resolve();
        });
        await settle();

        const output = renderedText(renderer!);
        for (const marker of screen.markers) {
          expect(output).not.toContain(marker);
        }
        // A check that only ran before the await must not go on to publish the record or refresh it.
        expect(fetchMock).not.toHaveBeenCalled();
        expect(redirectedToProfilePicker()).toBe(true);
        expect(shipmentGetKeys().length).toBeGreaterThanOrEqual(readsBeforeLock);
      } finally {
        releaseShipmentReads();
      }
    });
  }

  it("locking the profile removes plaintext shipment records from device storage", async () => {
    seedShipmentCache();
    await act(async () => {
      renderer = create(
        <Providers>
          <ShowAfterUnlock>{null}</ShowAfterUnlock>
        </Providers>,
      );
    });
    await settle();
    expect(authHandle?.isUnlocked).toBe(true);
    expect(memoryStorage.getItem(`offline_bundle_${SHEET_NAME}`)).toContain(STREET);
    expect(memoryStorage.getItem("offline_run_sheets")).toContain(ROUTE_NAME);

    await act(async () => {
      await Promise.resolve(authHandle?.lockProfile());
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    const stored = JSON.stringify(memoryStorage.dump());
    for (const marker of MARKERS) {
      expect(stored).not.toContain(marker);
    }
    expect(authHandle?.isUnlocked).toBe(false);
  });
});
