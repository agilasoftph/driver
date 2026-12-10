import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AuthContextValue } from "../lib/auth-context";
import type { DriverProfile, PendingChange, PendingStatusChange, RunSheet } from "../lib/types";

/**
 * Placeholders only. These are not credentials.
 * The assertions check that the locked session stops sending them.
 */
const PLACEHOLDER_SITE = "https://erp.example.test";
const PLACEHOLDER_API_KEY = "placeholder-api-key";
const PLACEHOLDER_API_SECRET = "placeholder-api-secret";

const mockStorage: Record<string, string> = {};

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn((key: string) => Promise.resolve(mockStorage[key] ?? null)),
    setItem: vi.fn((key: string, value: string) => {
      mockStorage[key] = value;
      return Promise.resolve();
    }),
    removeItem: vi.fn((key: string) => {
      delete mockStorage[key];
      return Promise.resolve();
    }),
    getAllKeys: vi.fn(() => Promise.resolve(Object.keys(mockStorage))),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  Alert: { alert: vi.fn() },
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));

vi.mock("expo-local-authentication", () => ({
  hasHardwareAsync: vi.fn(() => Promise.resolve(false)),
  isEnrolledAsync: vi.fn(() => Promise.resolve(false)),
  authenticateAsync: vi.fn(() => Promise.resolve({ success: false })),
}));

function profile(overrides: Partial<DriverProfile> = {}): DriverProfile {
  return {
    id: "profile-a",
    siteUrl: PLACEHOLDER_SITE,
    apiKey: PLACEHOLDER_API_KEY,
    apiSecret: PLACEHOLDER_API_SECRET,
    userName: "driver.a@example.test",
    fullName: "Driver A",
    driverName: "Driver A",
    driverId: "DRV-A",
    avatarColor: "#3478C6",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function sheet(name: string, driver: string): RunSheet {
  return {
    name,
    status: "Draft",
    driver,
    driver_name: driver,
    posting_date: "2026-01-02",
    route: "Dock to customer",
    vehicle: "VAN-1",
    modified: "2026-01-02 00:00:00",
  };
}

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => body,
  };
}

/**
 * Minimal DOM node so react-dom can mount AuthProvider without a browser.
 * The node never leaves this test file.
 */
function createContainer() {
  const documentNode = {
    nodeType: 9,
    nodeName: "#document",
    createElement: () => createContainer(),
    createTextNode: (text: string) => ({ nodeType: 3, nodeName: "#text", textContent: text }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const node: Record<string, unknown> = {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: documentNode,
    childNodes: [] as unknown[],
    style: {},
    textContent: "",
    addEventListener: () => {},
    removeEventListener: () => {},
    setAttribute: () => {},
    removeAttribute: () => {},
    appendChild(child: unknown) {
      (node.childNodes as unknown[]).push(child);
      return child;
    },
    removeChild(child: unknown) {
      node.childNodes = (node.childNodes as unknown[]).filter((item) => item !== child);
      return child;
    },
    insertBefore(child: unknown) {
      (node.childNodes as unknown[]).push(child);
      return child;
    },
  };
  return node;
}

async function mountAuth() {
  const { AuthProvider, useAuth } = await import("../lib/auth-context");
  let current: AuthContextValue | null = null;
  function Probe() {
    const ctx = useAuth();
    useEffect(() => {
      current = ctx;
    });
    current = ctx;
    return null;
  }
  const container = createContainer();
  const view = {
    event: undefined as Event | undefined,
    document: container.ownerDocument as Record<string, unknown>,
    HTMLIFrameElement: class HTMLIFrameElement {},
    HTMLElement: class HTMLElement {},
    Element: class Element {},
    Node: class Node {},
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { protocol: "https:", href: `${PLACEHOLDER_SITE}/` },
    navigator: { userAgent: "node" },
    getSelection: () => null,
  };
  (container.ownerDocument as Record<string, unknown>).defaultView = view;
  (container.ownerDocument as Record<string, unknown>).activeElement = null;
  (container.ownerDocument as Record<string, unknown>).body = null;
  vi.stubGlobal("window", view);
  vi.stubGlobal("document", view.document);
  const root: Root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(createElement(AuthProvider, null, createElement(Probe)));
  });
  if (!current) throw new Error("AuthProvider did not render");
  const read = () => {
    if (!current) throw new Error("AuthProvider did not render");
    return current;
  };
  return { root, read };
}

async function unlock(read: () => AuthContextValue, next: DriverProfile = profile()) {
  await act(async () => {
    read().unlockProfile(next);
  });
  return next;
}

const fetchMock = vi.fn();

beforeEach(async () => {
  for (const key of Object.keys(mockStorage)) delete mockStorage[key];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => jsonResponse({ data: [] }));
  vi.stubGlobal("fetch", fetchMock);
  const { configureFrappeApi } = await import("../lib/frappe-api");
  configureFrappeApi("", "", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function expectNoRequest(run: () => Promise<unknown>) {
  const before = fetchMock.mock.calls.length;
  await run().catch(() => {});
  const made = fetchMock.mock.calls.slice(before).map((call) => ({
    url: String(call[0]),
    method: (call[1] as { method?: string } | undefined)?.method ?? "GET",
    authorization: authorizationOf(call) ?? "",
  }));
  expect(made).toEqual([]);
}

function authorizationOf(call: unknown[]) {
  const init = call[1] as { headers?: Record<string, string> } | undefined;
  return init?.headers?.Authorization;
}

function filtersOf(call: unknown[]) {
  const url = new URL(String(call[0]));
  return JSON.parse(url.searchParams.get("filters") || "null");
}

describe("profile lock drops Frappe credentials before run sheet calls", () => {
  let root: Root;
  let read: () => AuthContextValue;

  beforeEach(async () => {
    const mounted = await mountAuth();
    root = mounted.root;
    read = mounted.read;
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root.unmount();
      });
    }
  });

  it("serves an unlocked driver's run sheets with that driver's filter and token", async () => {
    await unlock(read);
    fetchMock.mockImplementation(async () => jsonResponse({ data: [sheet("RS-A", "DRV-A")] }));
    const { refreshRunSheets } = await import("../lib/offline-store");

    const sheets = await refreshRunSheets(read().auth?.driverId);

    expect(sheets.map((item) => item.name)).toEqual(["RS-A"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authorizationOf(fetchMock.mock.calls[0])).toBe(
      `token ${PLACEHOLDER_API_KEY}:${PLACEHOLDER_API_SECRET}`,
    );
    expect(filtersOf(fetchMock.mock.calls[0])).toEqual([["driver", "=", "DRV-A"]]);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/resource/Transport%20Run%20Sheet");
  });

  it("refuses an unfiltered run sheet list while a profile is unlocked", async () => {
    await unlock(read);
    const { refreshRunSheets } = await import("../lib/offline-store");

    // The list screen passes auth.driverId. An empty id must not widen the query.
    await expectNoRequest(() => refreshRunSheets(undefined));
    await expectNoRequest(() => refreshRunSheets(""));
  });

  it("clears the in-memory client when the profile locks", async () => {
    await unlock(read);
    const { getFrappeConfig } = await import("../lib/frappe-api");

    await act(async () => {
      read().lockProfile();
    });

    expect(read().isUnlocked).toBe(false);
    expect(read().auth).toBeNull();
    expect(getFrappeConfig()).toEqual({ siteUrl: "", apiKey: "", apiSecret: "" });
  });

  it("does not refresh run sheets with the locked profile token or an empty driver filter", async () => {
    const saved = await unlock(read);
    await act(async () => {
      read().lockProfile();
    });
    const { refreshRunSheets, getCachedRunSheets, cacheRunSheets } = await import("../lib/offline-store");
    await cacheRunSheets([sheet("RS-CACHE", "DRV-A")]);
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        data: [sheet("RS-A", "DRV-A"), sheet("RS-OTHER", "DRV-OTHER")],
      }),
    );

    // app/(tabs)/run-sheets.tsx loadData: refreshRunSheets(auth?.driverId)
    const driverIdFromLockedScreen = read().auth?.driverId;
    await expectNoRequest(() => refreshRunSheets(driverIdFromLockedScreen));
    // A refresh that already captured the driver id must not keep using the locked token.
    await expectNoRequest(() => refreshRunSheets(saved.driverId));

    expect(await getCachedRunSheets()).toEqual([sheet("RS-CACHE", "DRV-A")]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not load a run sheet bundle or its addresses after lock", async () => {
    await unlock(read);
    await act(async () => {
      read().lockProfile();
    });
    const { refreshBundle } = await import("../lib/offline-store");
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes("Transport%20Leg") || url.includes("Transport Leg")) {
        return jsonResponse({
          data: [
            {
              name: "LEG-OTHER",
              parent: "RS-OTHER",
              idx: 1,
              status: "Pending",
              pick_address: "1 Other Customer Street",
              drop_address: "9 Other Customer Avenue",
            },
          ],
        });
      }
      return jsonResponse({
        data: { ...sheet("RS-OTHER", "DRV-OTHER"), pick_address: "1 Other Customer Street" },
      });
    });

    // app/run-sheet/[id].tsx and app/(tabs)/index.tsx both call refreshBundle(name).
    await expectNoRequest(() => refreshBundle("RS-OTHER"));
  });

  it("does not update run sheet status with the locked profile token", async () => {
    await unlock(read);
    await act(async () => {
      read().lockProfile();
    });
    const { updateRunSheetStatus } = await import("../lib/frappe-api");

    // app/run-sheet/[id].tsx handleStatusChange and the current-job complete action.
    await expectNoRequest(() => updateRunSheetStatus("RS-OTHER", "Completed"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not update legs, upload files, or sync queued edits after lock", async () => {
    await unlock(read);
    const { addPendingChange, addPendingStatusChange, syncPendingChanges, syncPendingStatusChanges } =
      await import("../lib/offline-store");
    const change: PendingChange = {
      id: "change-1",
      legName: "LEG-1",
      runSheetName: "RS-A",
      changes: { pick_notes: "left at dock" },
      timestamp: "2026-01-02T00:00:00.000Z",
      synced: false,
      photoUri: "file:///tmp/photo.jpg",
      photoType: "pick",
    };
    const statusChange: PendingStatusChange = {
      runSheetName: "RS-A",
      status: "Completed",
      timestamp: "2026-01-02T00:00:00.000Z",
    };
    await addPendingChange(change);
    await addPendingStatusChange(statusChange);
    await act(async () => {
      read().lockProfile();
    });
    const { updateLegFields, uploadFile, pushLiveLocation, syncShiftEntry, testConnection, getLinkedDriver } =
      await import("../lib/frappe-api");

    await expectNoRequest(() => updateLegFields("LEG-1", { pick_notes: "left at dock" }));
    await expectNoRequest(() => uploadFile("file:///tmp/photo.jpg", "Transport Leg", "LEG-1", "pick_photo"));
    await expectNoRequest(() => syncPendingChanges());
    await expectNoRequest(() => syncPendingStatusChanges());
    await expectNoRequest(() => pushLiveLocation("DRV-A", 0, 0, null));
    await expectNoRequest(() => syncShiftEntry("DRV-A", "2026-01-02T00:00:00.000Z", "2026-01-02T08:00:00.000Z", 1));
    await expectNoRequest(() => testConnection());
    await expectNoRequest(() => getLinkedDriver("driver.a@example.test"));
  });

  it("clears the client on logout, sign out, and removal of the active profile", async () => {
    const { getFrappeConfig, updateRunSheetStatus } = await import("../lib/frappe-api");

    await unlock(read);
    await act(async () => {
      read().logout();
    });
    expect(getFrappeConfig()).toEqual({ siteUrl: "", apiKey: "", apiSecret: "" });
    await expectNoRequest(() => updateRunSheetStatus("RS-A", "Completed"));

    await unlock(read);
    await act(async () => {
      await read().signOut();
    });
    expect(getFrappeConfig()).toEqual({ siteUrl: "", apiKey: "", apiSecret: "" });
    await expectNoRequest(() => updateRunSheetStatus("RS-A", "Completed"));

    const saved = await unlock(read);
    await act(async () => {
      await read().removeProfile(saved.id);
    });
    expect(getFrappeConfig()).toEqual({ siteUrl: "", apiKey: "", apiSecret: "" });
    await expectNoRequest(() => updateRunSheetStatus("RS-A", "Completed"));
  });

  it("still updates a run sheet for the unlocked driver", async () => {
    await unlock(read);
    const { updateRunSheetStatus } = await import("../lib/frappe-api");

    await updateRunSheetStatus("RS-A", "In Progress");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${PLACEHOLDER_SITE}/api/resource/Transport Run Sheet/RS-A`);
    expect(init.method).toBe("PUT");
    expect(authorizationOf(fetchMock.mock.calls[0])).toBe(
      `token ${PLACEHOLDER_API_KEY}:${PLACEHOLDER_API_SECRET}`,
    );
    expect(JSON.parse(init.body)).toEqual({ status: "In Progress" });
  });
});
