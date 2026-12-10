/**
 * Spec for the idle-session lock.
 *
 * Mounts AuthProvider and SessionTimeoutProvider in the same nesting as
 * app/_layout.tsx. Unlocking calls unlockProfile and then resetTimer, the
 * same sequence as app/profile-picker.tsx after a successful unlock.
 *
 * When the foreground idle timer fires, or the app becomes active after the
 * driver has been idle longer than the selected interval, that tree must:
 *   - mark the session timed out
 *   - lock the profile (isUnlocked false, activeProfile null)
 *   - clear the in-memory ERP token (getFrappeConfig empty)
 *   - router.replace("/profile-picker") from expo-router
 * Privileged reads and writes that the open job screens perform must not
 * succeed and must not send the unlocked profile's credential.
 *
 * These assertions fail while the timer only sets isTimedOut.
 */
import { createElement, type ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriverProfile } from "../lib/types";

const TIMEOUT_STORAGE_KEY = "session_timeout_minutes";
const MINUTE_MS = 60 * 1000;
const DRIVER_HOST = "erp.example.test";
const DRIVER_KEY = "placeholder-api-key";
const DRIVER_SECRET = "placeholder-api-secret";
const PICKUP_ADDRESS = "1 Pickup Street";
const DROP_ADDRESS = "9 Delivery Road";
const PICKUP_SIGNATURE = "placeholder-pickup-signature";
const DROP_SIGNATURE = "placeholder-dropoff-signature";
const RUN_SHEET = "RS-00001";
const LEG = "TL-00001";

const { replaceMock, emitAppState, appStateListeners } = vi.hoisted(() => {
  const appStateListeners = new Set<(state: string) => void>();
  return {
    replaceMock: vi.fn(),
    appStateListeners,
    emitAppState: (state: string) => {
      for (const listener of [...appStateListeners]) listener(state);
    },
  };
});

const memoryStorage: Record<string, string> = {};

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn((key: string) => Promise.resolve(memoryStorage[key] ?? null)),
    setItem: vi.fn((key: string, value: string) => {
      memoryStorage[key] = value;
      return Promise.resolve();
    }),
    removeItem: vi.fn((key: string) => {
      delete memoryStorage[key];
      return Promise.resolve();
    }),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    currentState: "active",
    addEventListener: (type: string, handler: (state: string) => void) => {
      if (type !== "change") throw new Error(`unexpected AppState event ${type}`);
      // Same contract as react-native AppState.addEventListener("change"):
      // the handler receives the next state and the subscription has remove().
      appStateListeners.add(handler);
      return { remove: () => appStateListeners.delete(handler) };
    },
  },
}));

vi.mock("expo-router", () => ({
  useRouter: () => ({ replace: replaceMock, push: vi.fn(), back: vi.fn() }),
  router: { replace: replaceMock, push: vi.fn(), back: vi.fn() },
}));

vi.mock("expo-local-authentication", () => ({
  hasHardwareAsync: vi.fn(() => Promise.resolve(false)),
  isEnrolledAsync: vi.fn(() => Promise.resolve(false)),
  authenticateAsync: vi.fn(() => Promise.resolve({ success: false })),
}));

type AuthApi = {
  auth: { apiKey: string; apiSecret: string; siteUrl: string } | null;
  activeProfile: DriverProfile | null;
  isUnlocked: boolean;
  unlockProfile: (profile: DriverProfile) => void;
};

type SessionApi = {
  timeoutMinutes: number;
  isTimedOut: boolean;
  setTimeoutMinutes: (minutes: number) => Promise<void>;
  resetTimer: () => void;
};

const sink: { auth: AuthApi | null; session: SessionApi | null } = { auth: null, session: null };

function Probe(): null {
  // Imported lazily so mocks are installed first. Assigned at module init below.
  const auth = useAuth() as AuthApi;
  const session = useSession() as SessionApi;
  sink.auth = auth;
  sink.session = session;
  return null;
}

let useAuth: () => unknown;
let useSession: () => unknown;
let AuthProvider: (props: { children: ReactNode }) => ReactNode;
let SessionTimeoutProvider: (props: { children: ReactNode }) => ReactNode;
let getFrappeConfig: () => { siteUrl: string; apiKey: string; apiSecret: string };
let configureFrappeApi: (siteUrl: string, apiKey: string, apiSecret: string) => void;
let refreshBundle: (name: string) => Promise<unknown>;
let refreshRunSheets: (driverId?: string) => Promise<unknown>;
let updateRunSheetStatus: (name: string, status: string) => Promise<void>;
let updateLegFields: (legName: string, changes: Record<string, unknown>) => Promise<void>;
let uploadFile: (fileUri: string, doctype: string, docname: string, fieldname: string) => Promise<string>;
let syncPendingChanges: () => Promise<number>;
let syncPendingStatusChanges: () => Promise<number>;
let addPendingChange: (change: {
  id: string;
  legName: string;
  runSheetName: string;
  timestamp: string;
  changes: Record<string, unknown>;
  photoUri?: string;
  photoType?: "pick" | "drop";
  synced: boolean;
}) => Promise<void>;
let addPendingStatusChange: (change: { runSheetName: string; status: string; timestamp: string }) => Promise<void>;
let getPendingChanges: () => Promise<Array<{ synced: boolean }>>;
let getPendingStatusChanges: () => Promise<unknown[]>;

const fetchMock = vi.fn();

function authorizationOf(init: RequestInit | undefined): string {
  const headers = init?.headers;
  if (!headers) return "";
  if (headers instanceof Headers) return headers.get("Authorization") ?? "";
  if (Array.isArray(headers)) {
    const found = headers.find(([name]) => name.toLowerCase() === "authorization");
    return found ? String(found[1]) : "";
  }
  const record = headers as Record<string, string>;
  return record.Authorization || record.authorization || "";
}

function requestTarget(url: unknown): string {
  const raw = String(url);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function requestIsDriver(url: unknown, init: RequestInit | undefined): boolean {
  const authz = authorizationOf(init);
  return authz.includes(DRIVER_KEY) && authz.includes(DRIVER_SECRET) && requestTarget(url).includes(DRIVER_HOST);
}

function installFetch() {
  fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
    if (!requestIsDriver(url, init)) {
      return { ok: false, status: 401, statusText: "Unauthorized", json: async () => ({}) };
    }
    const target = requestTarget(url);
    const method = init?.method ?? "GET";
    if (target.includes("/api/resource/Transport Leg")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          data: [
            {
              name: LEG,
              parent: RUN_SHEET,
              idx: 1,
              status: "Pending",
              pick_address: PICKUP_ADDRESS,
              drop_address: DROP_ADDRESS,
              pick_signature: PICKUP_SIGNATURE,
              drop_signature: DROP_SIGNATURE,
            },
          ],
        }),
      };
    }
    if (target.includes("/api/method/upload_file")) {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ message: { file_url: "/files/placeholder" } }) };
    }
    if (method === "PUT") {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ data: { status: "Completed" } }) };
    }
    if (/\/Transport Run Sheet\/[^/?]+/.test(target) && method === "GET") {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          data: {
            name: RUN_SHEET,
            status: "In-Progress",
            driver: "DRV-PLACEHOLDER",
            driver_name: "Test Driver",
            posting_date: "2026-01-01",
            route: "North",
            vehicle: "VAN-1",
            modified: "2026-01-01",
          },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({
        data: [
          {
            name: RUN_SHEET,
            status: "In-Progress",
            driver: "DRV-PLACEHOLDER",
            driver_name: "Test Driver",
            posting_date: "2026-01-01",
            route: "North",
            vehicle: "VAN-1",
            modified: "2026-01-01",
          },
        ],
      }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);
}

function profile(): DriverProfile {
  return {
    id: "profile-under-test",
    siteUrl: `https://${DRIVER_HOST}`,
    apiKey: DRIVER_KEY,
    apiSecret: DRIVER_SECRET,
    userName: "driver@example.test",
    fullName: "Test Driver",
    driverName: "Test Driver",
    driverId: "DRV-PLACEHOLDER",
    avatarColor: "#3478C6",
    pin: "0000",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

let root: Root | null = null;

function installDom() {
  const host = globalThis as unknown as Record<string, unknown>;
  host.window = globalThis;
  host.IS_REACT_ACT_ENVIRONMENT = true;
  host.HTMLIFrameElement = class HTMLIFrameElement {};
  host.HTMLElement = class HTMLElement {};
  host.Element = class Element {};
  host.Node = class Node {};

  function node(nodeType: number, tag = ""): any {
    return {
      nodeType,
      tagName: tag,
      nodeName: tag ? tag.toUpperCase() : "",
      ownerDocument: null as unknown,
      parentNode: null as unknown,
      childNodes: [] as unknown[],
      style: {},
      textContent: "",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      setAttribute() {},
      getAttribute() { return null; },
      hasAttribute() { return false; },
      appendChild(child: { parentNode: unknown }) {
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      },
      removeChild(child: unknown) {
        this.childNodes = this.childNodes.filter((entry: unknown) => entry !== child);
        return child;
      },
      insertBefore(child: { parentNode: unknown }, ref: unknown) {
        child.parentNode = this;
        const index = this.childNodes.indexOf(ref);
        if (index < 0) this.childNodes.push(child);
        else this.childNodes.splice(index, 0, child);
        return child;
      },
      addEventListener() {},
      removeEventListener() {},
      contains() { return false; },
    };
  }

  const doc = node(9, "#document");
  const body = node(1, "div");
  body.ownerDocument = doc;
  doc.documentElement = body;
  doc.body = body;
  doc.activeElement = null;
  doc.createElement = (tag: string) => {
    const element = node(1, tag);
    element.ownerDocument = doc;
    return element;
  };
  doc.createElementNS = (_namespace: string, tag: string) => doc.createElement(tag);
  doc.createTextNode = (text: string) => {
    const textNode = node(3);
    textNode.ownerDocument = doc;
    textNode.nodeValue = String(text);
    return textNode;
  };
  globalThis.document = doc as unknown as Document;
}

function createContainer() {
  const container = globalThis.document.createElement("div");
  return container;
}

async function mountSession() {
  const container = createContainer();
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(AuthProvider, null, createElement(SessionTimeoutProvider, null, createElement(Probe))),
    );
  });
  await act(async () => {});
}

async function unlockAndStartTimer() {
  await act(async () => {
    sink.auth!.unlockProfile(profile());
    sink.session!.resetTimer();
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function expectSessionStillOpen() {
  expect(sink.session!.isTimedOut).toBe(false);
  expect(sink.auth!.isUnlocked).toBe(true);
  expect(sink.auth!.activeProfile?.id).toBe("profile-under-test");
  expect(getFrappeConfig()).toMatchObject({ siteUrl: `https://${DRIVER_HOST}`, apiKey: DRIVER_KEY, apiSecret: DRIVER_SECRET });
  expect(replaceMock).not.toHaveBeenCalled();

  fetchMock.mockClear();
  const bundle = await refreshBundle(RUN_SHEET);
  expect(JSON.stringify(bundle)).toContain(DROP_ADDRESS);
  expect(JSON.stringify(bundle)).toContain(PICKUP_ADDRESS);
  expect(JSON.stringify(bundle)).toContain(PICKUP_SIGNATURE);
  expect(JSON.stringify(bundle)).toContain(DROP_SIGNATURE);
  expect(fetchMock.mock.calls.some(([url, init]) => requestIsDriver(url, init as RequestInit))).toBe(true);

  fetchMock.mockClear();
  await updateRunSheetStatus(RUN_SHEET, "Completed");
  expect(fetchMock.mock.calls.some(([url, init]) => requestIsDriver(url, init as RequestInit) && (init as RequestInit)?.method === "PUT")).toBe(true);

  fetchMock.mockClear();
  await updateLegFields(LEG, { status: "Completed", drop_signed_by: "Receiver" });
  expect(fetchMock.mock.calls.some(([url, init]) => requestIsDriver(url, init as RequestInit) && requestTarget(url).includes("Transport Leg"))).toBe(true);

  fetchMock.mockClear();
  await uploadFile("file:///placeholder/signature.jpg", "Transport Leg", LEG, "drop_signature");
  expect(fetchMock.mock.calls.some(([url, init]) => requestIsDriver(url, init as RequestInit) && requestTarget(url).includes("/api/method/upload_file"))).toBe(true);
}

async function queueOfflineWork() {
  await addPendingChange({
    id: "pending-leg-1",
    legName: LEG,
    runSheetName: RUN_SHEET,
    timestamp: "2026-01-01T00:00:00.000Z",
    changes: { status: "Completed", drop_notes: "left at door" },
    photoUri: "file:///placeholder/signature.jpg",
    photoType: "drop",
    synced: false,
  });
  await addPendingStatusChange({ runSheetName: RUN_SHEET, status: "Completed", timestamp: "2026-01-01T00:00:00.000Z" });
}

async function expectSessionLocked() {
  expect(sink.session!.isTimedOut).toBe(true);

  // The open job screens read and update through these calls. After the idle
  // interval they must fail closed, before we assert the lock flags, so a fix
  // that only flips a flag still fails.
  fetchMock.mockClear();
  await expect(refreshBundle(RUN_SHEET)).rejects.toThrow();
  await expect(refreshRunSheets("DRV-PLACEHOLDER")).rejects.toThrow();
  await expect(updateRunSheetStatus(RUN_SHEET, "Hold")).rejects.toThrow();
  await expect(updateLegFields(LEG, { status: "Completed", drop_signature: DROP_SIGNATURE })).rejects.toThrow();
  await expect(uploadFile("file:///placeholder/signature.jpg", "Transport Leg", LEG, "drop_signature")).rejects.toThrow();

  const syncedLegs = await syncPendingChanges();
  const syncedStatuses = await syncPendingStatusChanges();
  expect(syncedLegs).toBe(0);
  expect(syncedStatuses).toBe(0);
  expect(await getPendingChanges()).toHaveLength(1);
  expect((await getPendingChanges())[0]?.synced).toBe(false);
  expect(await getPendingStatusChanges()).toHaveLength(1);

  for (const [url, init] of fetchMock.mock.calls) {
    expect(requestIsDriver(url, init as RequestInit)).toBe(false);
    expect(authorizationOf(init as RequestInit)).not.toContain(DRIVER_KEY);
    expect(authorizationOf(init as RequestInit)).not.toContain(DRIVER_SECRET);
    expect(requestTarget(url)).not.toContain(DRIVER_HOST);
  }

  expect(sink.auth!.isUnlocked).toBe(false);
  expect(sink.auth!.activeProfile).toBeNull();
  expect(sink.auth!.auth).toBeNull();
  expect(getFrappeConfig()).toEqual({ siteUrl: "", apiKey: "", apiSecret: "" });
  expect(replaceMock.mock.calls.some((args) => args[0] === "/profile-picker")).toBe(true);
}

beforeAll(async () => {
  installDom();
  const auth = await import("../lib/auth-context");
  const session = await import("../lib/session-timeout");
  const api = await import("../lib/frappe-api");
  const store = await import("../lib/offline-store");
  useAuth = auth.useAuth as () => unknown;
  AuthProvider = auth.AuthProvider as (props: { children: ReactNode }) => ReactNode;
  useSession = session.useSessionTimeout as () => unknown;
  SessionTimeoutProvider = session.SessionTimeoutProvider as (props: { children: ReactNode }) => ReactNode;
  getFrappeConfig = api.getFrappeConfig;
  configureFrappeApi = api.configureFrappeApi;
  refreshBundle = store.refreshBundle;
  refreshRunSheets = store.refreshRunSheets;
  updateRunSheetStatus = api.updateRunSheetStatus;
  updateLegFields = api.updateLegFields;
  uploadFile = api.uploadFile;
  syncPendingChanges = store.syncPendingChanges;
  syncPendingStatusChanges = store.syncPendingStatusChanges;
  addPendingChange = store.addPendingChange;
  addPendingStatusChange = store.addPendingStatusChange;
  getPendingChanges = store.getPendingChanges;
  getPendingStatusChanges = store.getPendingStatusChanges;
});

beforeEach(() => {
  for (const key of Object.keys(memoryStorage)) delete memoryStorage[key];
  appStateListeners.clear();
  replaceMock.mockClear();
  configureFrappeApi("", "", "");
  installFetch();
  vi.useFakeTimers();
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  sink.auth = null;
  sink.session = null;
  vi.useRealTimers();
});

describe("idle session lock", () => {
  it("foreground idle timer locks the open driver session at the default 15 minutes", async () => {
    await mountSession();
    expect(sink.session!.timeoutMinutes).toBe(15);
    await unlockAndStartTimer();
    await queueOfflineWork();
    await expectSessionStillOpen();

    await advance(15 * MINUTE_MS - 1);
    expect(sink.session!.isTimedOut).toBe(false);
    expect(sink.auth!.isUnlocked).toBe(true);

    await advance(1);
    await expectSessionLocked();
  });

  it("background resume after the idle interval locks even if the foreground timer did not fire", async () => {
    await mountSession();
    await unlockAndStartTimer();
    await queueOfflineWork();
    await expectSessionStillOpen();

    vi.clearAllTimers();
    await act(async () => {
      vi.setSystemTime(new Date(Date.now() + 15 * MINUTE_MS + 1));
      emitAppState("active");
    });

    await expectSessionLocked();
  });

  it("returning to the foreground before the interval keeps the session and the resumed timer still locks", async () => {
    await mountSession();
    await unlockAndStartTimer();
    await queueOfflineWork();

    vi.clearAllTimers();
    await act(async () => {
      vi.setSystemTime(new Date(Date.now() + MINUTE_MS));
      emitAppState("active");
    });
    await expectSessionStillOpen();

    await advance(15 * MINUTE_MS);
    await expectSessionLocked();
  });

  it("the timeout chosen in settings locks at that interval", async () => {
    await mountSession();
    await act(async () => {
      await sink.session!.setTimeoutMinutes(5);
    });
    expect(sink.session!.timeoutMinutes).toBe(5);
    expect(memoryStorage[TIMEOUT_STORAGE_KEY]).toBe("5");
    await unlockAndStartTimer();
    await queueOfflineWork();

    await advance(5 * MINUTE_MS - 1);
    expect(sink.auth!.isUnlocked).toBe(true);
    expect(sink.session!.isTimedOut).toBe(false);

    await advance(1);
    await expectSessionLocked();
  });

  it("a timeout saved for the next launch locks at the saved interval", async () => {
    memoryStorage[TIMEOUT_STORAGE_KEY] = "10";
    await mountSession();
    expect(sink.session!.timeoutMinutes).toBe(10);
    await unlockAndStartTimer();
    await queueOfflineWork();

    await advance(10 * MINUTE_MS - 1);
    expect(sink.auth!.isUnlocked).toBe(true);

    await advance(1);
    await expectSessionLocked();
  });

  it("driver activity resets the idle interval", async () => {
    await mountSession();
    await unlockAndStartTimer();
    await queueOfflineWork();

    await advance(14 * MINUTE_MS);
    await act(async () => {
      sink.session!.resetTimer();
    });
    await advance(14 * MINUTE_MS);
    expect(sink.session!.isTimedOut).toBe(false);
    expect(sink.auth!.isUnlocked).toBe(true);
    await expectSessionStillOpen();

    await advance(MINUTE_MS);
    await expectSessionLocked();
  });

  it("a timeout of never does not lock the session", async () => {
    await mountSession();
    await act(async () => {
      await sink.session!.setTimeoutMinutes(0);
    });
    await unlockAndStartTimer();
    await queueOfflineWork();

    await advance(24 * 60 * MINUTE_MS);
    vi.clearAllTimers();
    await act(async () => {
      vi.setSystemTime(new Date(Date.now() + 24 * 60 * MINUTE_MS));
      emitAppState("active");
    });

    expect(sink.session!.isTimedOut).toBe(false);
    expect(sink.auth!.isUnlocked).toBe(true);
    expect(replaceMock).not.toHaveBeenCalled();
    await expectSessionStillOpen();
  });
});
