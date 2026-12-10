/**
 * Security spec for the driver profile picker.
 *
 * A saved profile must not become the active Frappe session until a PIN or a
 * successful biometric check for that same profile id succeeds. The credentials
 * installed after a successful check are the ones stored for that id, not the
 * object the list rendered and not another profile that happens to share a PIN.
 *
 * Run:
 * pnpm exec vitest run --config tests/profile-picker-auth.vitest.config.ts tests/profile-picker-auth.test.tsx
 */
import React from "react";
import { act } from "react";
// @ts-expect-error This project does not ship types for react-dom/client.
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "../lib/auth-context";
import {
  configureFrappeApi,
  fetchRunSheetBundle,
  fetchRunSheets,
  getFrappeConfig,
  pushLiveLocation,
  syncShiftEntry,
  updateLegFields,
  updateRunSheetStatus,
  uploadFile,
} from "../lib/frappe-api";
import {
  addPendingChange,
  addPendingStatusChange,
  syncPendingChanges,
  syncPendingStatusChanges,
} from "../lib/offline-store";
import { addProfile, getProfiles, saveProfiles } from "../lib/profile-manager";
import { SessionTimeoutProvider } from "../lib/session-timeout";
import { LiveLocationProvider } from "../lib/live-location";
import { ShiftLogProvider } from "../lib/shift-log";
import { SyncProvider } from "../lib/sync-context";
import type { DriverProfile } from "../lib/types";

const KEY_A = "placeholder-key-a";
const SECRET_A = "placeholder-secret-a";
const KEY_B = "placeholder-key-b";
const SECRET_B = "placeholder-secret-b";
const KEY_SWAPPED = "placeholder-key-swapped";
const SECRET_SWAPPED = "placeholder-secret-swapped";
const PIN_A = "placeholder-pin-a";
const PIN_B = "placeholder-pin-b";
const PIN_WRONG = "placeholder-pin-wrong";
const PIN_SET = "placeholder-pin-set";
const SITE_A = "https://site-a.example.test";
const SITE_B = "https://site-b.example.test";

const ui = vi.hoisted(() => ({
  pressHandlers: new Map<any, () => any>(),
  inputs: new Map<any, any>(),
  listData: [] as any[],
  alerts: [] as { title: string; message?: string; buttons?: any[] }[],
  fetches: [] as { url: string; init?: any }[],
  session: {
    isUnlocked: false,
    userName: null as string | null,
    driverId: null as string | null,
    unlockProfile: null as null | ((profile: DriverProfile) => void),
    lockProfile: null as null | (() => void),
  },
}));

const platform = vi.hoisted(() => ({
  OS: "ios",
  select: (spec: Record<string, unknown>) => spec.ios ?? spec.default,
}));

const router = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  back: vi.fn(),
}));

const localAuth = vi.hoisted(() => ({
  hasHardwareAsync: vi.fn(async () => true),
  isEnrolledAsync: vi.fn(async () => true),
  authenticateAsync: vi.fn(async (_options?: unknown): Promise<any> => ({ success: false })),
}));

const memory = vi.hoisted(() => {
  const data: Record<string, string> = {};
  return {
    data,
    clear() {
      for (const key of Object.keys(data)) delete data[key];
    },
  };
});

vi.hoisted(() => {
  class HTMLIFrameElement {}
  (globalThis as any).HTMLIFrameElement = HTMLIFrameElement;
  (globalThis as any).HTMLElement = class HTMLElement {};
  (globalThis as any).Element = class Element {};
  (globalThis as any).Node = class DOMNode {};
  (globalThis as any).SVGElement = class SVGElement {};
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  function makeNode(name: string, owner: any) {
    const node: any = {
      nodeType: name === "#text" ? 3 : name === "#comment" ? 8 : name === "#fragment" ? 11 : 1,
      nodeName: name,
      tagName: String(name).toUpperCase(),
      childNodes: [] as any[],
      style: {},
      attributes: {} as Record<string, string>,
      parentNode: null,
      ownerDocument: owner,
      nodeValue: "",
      namespaceURI: "http://www.w3.org/1999/xhtml",
    };
    let explicit: string | null = null;
    node.appendChild = (child: any) => {
      if (child.parentNode) child.parentNode.removeChild(child);
      node.childNodes.push(child);
      child.parentNode = node;
      return child;
    };
    node.removeChild = (child: any) => {
      node.childNodes = node.childNodes.filter((item: any) => item !== child);
      child.parentNode = null;
      return child;
    };
    node.insertBefore = (child: any, ref: any) => {
      if (child.parentNode) child.parentNode.removeChild(child);
      const index = ref ? node.childNodes.indexOf(ref) : -1;
      node.childNodes.splice(index < 0 ? node.childNodes.length : index, 0, child);
      child.parentNode = node;
      return child;
    };
    node.addEventListener = () => {};
    node.removeEventListener = () => {};
    node.setAttribute = (key: string, value: unknown) => {
      node.attributes[key] = String(value);
    };
    node.getAttribute = (key: string) => (key in node.attributes ? node.attributes[key] : null);
    node.removeAttribute = (key: string) => {
      delete node.attributes[key];
    };
    node.hasAttribute = (key: string) => key in node.attributes;
    node.focus = () => {};
    node.blur = () => {};
    node.contains = (other: any) => {
      if (node === other) return true;
      return node.childNodes.some((child: any) => (child.contains ? child.contains(other) : child === other));
    };
    Object.defineProperty(node, "firstChild", { get: () => node.childNodes[0] || null });
    Object.defineProperty(node, "lastChild", { get: () => node.childNodes[node.childNodes.length - 1] || null });
    Object.defineProperty(node, "nextSibling", {
      get() {
        if (!node.parentNode) return null;
        const index = node.parentNode.childNodes.indexOf(node);
        return node.parentNode.childNodes[index + 1] || null;
      },
    });
    Object.defineProperty(node, "parentElement", { get: () => node.parentNode });
    Object.defineProperty(node, "textContent", {
      get() {
        if (node.nodeType === 3 || node.nodeType === 8) return node.nodeValue || "";
        if (node.childNodes.length) return node.childNodes.map((child: any) => child.textContent || "").join("");
        return explicit ?? "";
      },
      set(value: unknown) {
        explicit = String(value);
      },
    });
    return node;
  }

  const document = makeNode("#document", null);
  document.nodeType = 9;
  document.createElement = (name: string) => makeNode(name, document);
  document.createElementNS = (_ns: string, name: string) => document.createElement(name);
  document.createTextNode = (text: string) => {
    const node = makeNode("#text", document);
    node.nodeValue = String(text);
    return node;
  };
  document.createComment = (text: string) => {
    const node = makeNode("#comment", document);
    node.nodeValue = String(text);
    return node;
  };
  document.createDocumentFragment = () => makeNode("#fragment", document);
  document.documentElement = document.createElement("html");
  document.head = document.createElement("head");
  document.body = document.createElement("body");
  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);
  document.defaultView = globalThis;
  document.activeElement = document.body;
  (globalThis as any).document = document;
  (globalThis as any).window = globalThis;
  (globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0);
  (globalThis as any).cancelAnimationFrame = (id: number) => clearTimeout(id);
});

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => (key in memory.data ? memory.data[key] : null),
    setItem: async (key: string, value: string) => {
      memory.data[key] = value;
    },
    removeItem: async (key: string) => {
      delete memory.data[key];
    },
  },
}));

vi.mock("expo-local-authentication", () => ({
  hasHardwareAsync: () => localAuth.hasHardwareAsync(),
  isEnrolledAsync: () => localAuth.isEnrolledAsync(),
  authenticateAsync: (options?: unknown) => localAuth.authenticateAsync(options),
}));

vi.mock("expo-router", () => ({
  useRouter: () => router,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@expo/vector-icons/MaterialIcons", () => ({
  default: () => null,
}));

vi.mock("react-native", () => {
  const React = require("react");
  function captureRef(map: Map<any, any>, value: any) {
    return (el: any) => {
      if (el) map.set(el, value);
    };
  }
  function TouchableOpacity(props: any) {
    return React.createElement("button", { ref: captureRef(ui.pressHandlers, props.onPress) }, props.children);
  }
  function TextInput(props: any) {
    return React.createElement("input", {
      ref: captureRef(ui.inputs, props),
      placeholder: props.placeholder,
    });
  }
  function FlatList(props: any) {
    ui.listData = Array.isArray(props.data) ? props.data : [];
    const rows = ui.listData.map((item: any, index: number) =>
      React.createElement(React.Fragment, { key: props.keyExtractor ? props.keyExtractor(item) : index }, props.renderItem({ item, index })),
    );
    const empty = !ui.listData.length
      ? typeof props.ListEmptyComponent === "function"
        ? React.createElement(props.ListEmptyComponent)
        : props.ListEmptyComponent
      : null;
    return React.createElement("div", null, rows, empty);
  }
  const host = (tag: string) =>
    function Host(props: any) {
      return React.createElement(tag, null, props.children);
    };
  return {
    Platform: platform,
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
    Alert: {
      alert: (title: string, message?: string, buttons?: any[]) => {
        ui.alerts.push({ title, message, buttons });
      },
    },
    StyleSheet: {
      create: (styles: unknown) => styles,
      absoluteFillObject: {},
      hairlineWidth: 1,
      flatten: (style: unknown) => style,
    },
    View: host("div"),
    Text: host("span"),
    ScrollView: host("div"),
    KeyboardAvoidingView: host("div"),
    StatusBar: () => null,
    ActivityIndicator: () => null,
    Switch: host("div"),
    RefreshControl: () => null,
    FlatList,
    TouchableOpacity,
    TextInput,
    Linking: { openURL: vi.fn() },
  };
});

import ProfilePickerScreen from "../app/profile-picker";
import LoginScreen from "../app/login";
import SettingsTab from "../app/(tabs)/settings";

const mounted: { render: (node: React.ReactNode) => void; unmount: () => void }[] = [];

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function installFetch(handler?: (url: string, init?: any) => any) {
  (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
    ui.fetches.push({ url: String(url), init });
    if (handler) return handler(String(url), init);
    return jsonResponse({ data: [] });
  });
}

function walk(node: any, acc: any[] = []): any[] {
  if (!node) return acc;
  acc.push(node);
  for (const child of node.childNodes || []) walk(child, acc);
  return acc;
}

function SessionProbe() {
  const ctx = useAuth();
  ui.session.isUnlocked = ctx.isUnlocked;
  ui.session.userName = ctx.auth?.userName ?? null;
  ui.session.driverId = ctx.auth?.driverId ?? null;
  ui.session.unlockProfile = ctx.unlockProfile;
  ui.session.lockProfile = ctx.lockProfile;
  return null;
}

function PickerHarness() {
  return (
    <AuthProvider>
      <SessionTimeoutProvider>
        <SessionProbe />
        <ProfilePickerScreen />
      </SessionTimeoutProvider>
    </AuthProvider>
  );
}

function SettingsHarness() {
  return (
    <AuthProvider>
      <SessionTimeoutProvider>
        <SyncProvider>
          <LiveLocationProvider>
            <ShiftLogProvider>
              <SessionProbe />
              <SettingsTab />
            </ShiftLogProvider>
          </LiveLocationProvider>
        </SyncProvider>
      </SessionTimeoutProvider>
    </AuthProvider>
  );
}

function LoginHarness() {
  return (
    <AuthProvider>
      <SessionProbe />
      <LoginScreen />
    </AuthProvider>
  );
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }
}

async function render(element: React.ReactElement) {
  const document = (globalThis as any).document;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push(root);
  await act(async () => {
    root.render(element);
  });
  await settle();
  return container;
}

async function press(container: any, label: string) {
  const buttons = walk(container).filter((node) => node.nodeName === "button");
  const button = buttons.find((node) => String(node.textContent || "").includes(label));
  expect(button, `button containing "${label}"`).toBeTruthy();
  const handler = ui.pressHandlers.get(button) as undefined | (() => Promise<void> | void);
  if (typeof handler !== "function") throw new Error(`missing handler for ${label}`);
  await act(async () => {
    await handler();
  });
  await settle();
}

function inputByPlaceholder(container: any, placeholder: string) {
  const input = walk(container)
    .filter((node) => node.nodeName === "input")
    .find((node) => ui.inputs.get(node)?.placeholder === placeholder);
  expect(input, `input ${placeholder}`).toBeTruthy();
  return ui.inputs.get(input);
}

function authorizationOf(init: any): string {
  const headers = init?.headers || {};
  if (typeof headers.get === "function") return headers.get("Authorization") || "";
  return headers.Authorization || headers.authorization || "";
}

async function authorizationsFromDriverOperations(): Promise<string[]> {
  const start = ui.fetches.length;
  const attempts: Array<() => Promise<unknown>> = [
    () => fetchRunSheets("DRV-A"),
    () => fetchRunSheetBundle("RS-1"),
    () => updateLegFields("LEG-1", { pick_notes: "note" }),
    () => updateRunSheetStatus("RS-1", "Completed"),
    () => uploadFile("file:///placeholder.jpg", "Transport Leg", "LEG-1", "pick_photo"),
    () => pushLiveLocation("DRV-A", 1, 2, null),
    () => syncShiftEntry("DRV-A", "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z", 1000),
    async () => {
      await addPendingChange({
        id: "pending-leg",
        legName: "LEG-1",
        runSheetName: "RS-1",
        timestamp: "2026-01-01T00:00:00.000Z",
        changes: { drop_notes: "note" },
        photoUri: "file:///placeholder.jpg",
        photoType: "pick",
        synced: false,
      });
      await syncPendingChanges();
    },
    async () => {
      await addPendingStatusChange({
        runSheetName: "RS-1",
        status: "Completed",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await syncPendingStatusChanges();
    },
  ];
  for (const attempt of attempts) {
    try {
      await attempt();
    } catch {
      // A refused unlock leaves the client without a site URL. That must not
      // throw out of the spec, and any request that did leave is still checked.
    }
  }
  return ui.fetches.slice(start).map((call) => authorizationOf(call.init));
}

function expectNotAuthorizedAs(headers: string[], key: string, secret: string) {
  for (const header of headers) {
    expect(header).not.toContain(key);
    expect(header).not.toContain(secret);
  }
}

async function saveDriver(overrides: Partial<DriverProfile> & Pick<DriverProfile, "userName" | "fullName" | "siteUrl">) {
  return addProfile({
    apiKey: KEY_A,
    apiSecret: SECRET_A,
    driverName: overrides.fullName,
    driverId: "DRV-A",
    ...overrides,
  });
}

beforeEach(() => {
  memory.clear();
  ui.pressHandlers.clear();
  ui.inputs.clear();
  ui.listData = [];
  ui.alerts = [];
  ui.fetches = [];
  ui.session.isUnlocked = false;
  ui.session.userName = null;
  ui.session.driverId = null;
  ui.session.unlockProfile = null;
  ui.session.lockProfile = null;
  platform.OS = "ios";
  router.replace.mockClear();
  router.push.mockClear();
  router.back.mockClear();
  localAuth.authenticateAsync.mockReset();
  localAuth.authenticateAsync.mockResolvedValue({ success: false });
  configureFrappeApi("", "", "");
  installFetch();
});

afterEach(() => {
  while (mounted.length) {
    const root = mounted.pop();
    act(() => {
      root?.unmount();
    });
  }
});

describe("profile picker authentication", () => {
  it("does not activate a saved profile that has no PIN, and does not send that profile's credentials", async () => {
    await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
      driverId: "DRV-A",
    });
    await saveDriver({
      userName: "driver.b",
      fullName: "Driver B",
      siteUrl: SITE_B,
      apiKey: KEY_B,
      apiSecret: SECRET_B,
      driverId: "DRV-B",
      driverName: "Driver B",
    });

    const container = await render(<PickerHarness />);
    expect(ui.listData.map((item) => item.fullName).sort()).toEqual(["Driver A", "Driver B"]);

    await press(container, "Driver A");

    const headers = await authorizationsFromDriverOperations();
    expectNotAuthorizedAs(headers, KEY_A, SECRET_A);
    expectNotAuthorizedAs(headers, KEY_B, SECRET_B);
    expect(getFrappeConfig().apiKey).not.toBe(KEY_A);
    expect(getFrappeConfig().apiSecret).not.toBe(SECRET_A);
    expect(ui.session.isUnlocked).toBe(false);
    expect(ui.session.userName).toBeNull();
    expect(router.replace.mock.calls.some((call) => call[0] === "/(tabs)")).toBe(false);
  });

  it("does not include API credentials on the profile cards it renders", async () => {
    await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
    });
    await render(<PickerHarness />);
    expect(ui.listData.length).toBeGreaterThan(0);
    for (const item of ui.listData) {
      expect(item.apiKey).toBeFalsy();
      expect(item.apiSecret).toBeFalsy();
      expect(JSON.stringify(item)).not.toContain(KEY_A);
      expect(JSON.stringify(item)).not.toContain(SECRET_A);
    }
  });

  it("treats an empty PIN the same as no PIN", async () => {
    await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
      pin: "",
    });
    const container = await render(<PickerHarness />);
    await press(container, "Driver A");
    expect(ui.session.isUnlocked).toBe(false);
    expect(getFrappeConfig().apiKey).not.toBe(KEY_A);
  });

  it("does not unlock when biometric authentication fails and no PIN is stored", async () => {
    localAuth.authenticateAsync.mockResolvedValue({ success: false });
    await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
      useBiometric: true,
    });
    const container = await render(<PickerHarness />);
    await press(container, "Driver A");
    expect(localAuth.authenticateAsync).toHaveBeenCalled();
    expect(ui.session.isUnlocked).toBe(false);
    expect(getFrappeConfig().apiKey).not.toBe(KEY_A);
    expectNotAuthorizedAs(await authorizationsFromDriverOperations(), KEY_A, SECRET_A);
  });

  it("does not unlock on web when biometric is requested and no PIN is stored", async () => {
    platform.OS = "web";
    localAuth.authenticateAsync.mockResolvedValue({ success: true });
    await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
      useBiometric: true,
    });
    const container = await render(<PickerHarness />);
    await press(container, "Driver A");
    expect(ui.session.isUnlocked).toBe(false);
    expect(getFrappeConfig().apiKey).not.toBe(KEY_A);
    expect(router.replace.mock.calls.some((call) => call[0] === "/(tabs)")).toBe(false);
  });

  it("does not unlock when biometric authentication fails, even if a PIN is stored, until that PIN is entered", async () => {
    localAuth.authenticateAsync.mockResolvedValue({ success: false });
    await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
      useBiometric: true,
      pin: PIN_A,
    });
    const container = await render(<PickerHarness />);
    await press(container, "Driver A");
    expect(ui.session.isUnlocked).toBe(false);
    expect(getFrappeConfig().apiKey).not.toBe(KEY_A);
    const pinField = inputByPlaceholder(container, "Enter PIN");
    await act(async () => {
      pinField.onChangeText(PIN_WRONG);
    });
    await press(container, "Unlock");
    expect(ui.session.isUnlocked).toBe(false);
    expect(getFrappeConfig().apiKey).not.toBe(KEY_A);
    expectNotAuthorizedAs(await authorizationsFromDriverOperations(), KEY_A, SECRET_A);
  });

  it("rejects a wrong PIN and does not install that profile's API credentials", async () => {
    await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
      pin: PIN_A,
    });
    const container = await render(<PickerHarness />);
    await press(container, "Driver A");
    expect(ui.session.isUnlocked).toBe(false);
    const pinField = inputByPlaceholder(container, "Enter PIN");
    await act(async () => {
      pinField.onChangeText(PIN_WRONG);
    });
    await settle();
    await press(container, "Unlock");
    expect(ui.session.isUnlocked).toBe(false);
    expect(ui.session.userName).toBeNull();
    expect(getFrappeConfig().apiKey).not.toBe(KEY_A);
    expect(getFrappeConfig().apiSecret).not.toBe(SECRET_A);
    expect(router.replace.mock.calls.some((call) => call[0] === "/(tabs)")).toBe(false);
    expectNotAuthorizedAs(await authorizationsFromDriverOperations(), KEY_A, SECRET_A);
  });

  it("after the correct PIN, uses the stored credentials for the tapped profile id", async () => {
    const savedA = await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
      driverId: "DRV-A",
      pin: PIN_A,
    });
    await saveDriver({
      userName: "driver.b",
      fullName: "Driver B",
      siteUrl: SITE_B,
      apiKey: KEY_B,
      apiSecret: SECRET_B,
      driverId: "DRV-B",
      driverName: "Driver B",
      pin: PIN_B,
    });

    const container = await render(<PickerHarness />);
    const renderedA = ui.listData.find((item) => item.id === savedA.id);
    expect(renderedA).toBeTruthy();
    await press(container, "Driver A");

    renderedA.apiKey = KEY_SWAPPED;
    renderedA.apiSecret = SECRET_SWAPPED;
    renderedA.userName = "driver.swapped";
    renderedA.driverId = "DRV-SWAPPED";
    renderedA.siteUrl = SITE_B;

    const stored = await getProfiles();
    stored.unshift({
      ...stored.find((item) => item.id === savedA.id)!,
      id: "profile-decoy",
      userName: "driver.decoy",
      fullName: "Driver Decoy",
      driverId: "DRV-DECOY",
      siteUrl: SITE_B,
      apiKey: KEY_B,
      apiSecret: SECRET_B,
      pin: PIN_A,
    });
    await saveProfiles(stored);

    const pinField = inputByPlaceholder(container, "Enter PIN");
    await act(async () => {
      pinField.onChangeText(PIN_A);
    });
    await settle();
    await press(container, "Unlock");

    expect(ui.session.isUnlocked).toBe(true);
    expect(ui.session.userName).toBe("driver.a");
    expect(ui.session.driverId).toBe("DRV-A");
    expect(getFrappeConfig()).toMatchObject({ siteUrl: SITE_A, apiKey: KEY_A, apiSecret: SECRET_A });
    const headers = await authorizationsFromDriverOperations();
    expect(headers.some((header) => header.includes(KEY_A) && header.includes(SECRET_A))).toBe(true);
    expectNotAuthorizedAs(headers, KEY_B, SECRET_B);
    expectNotAuthorizedAs(headers, KEY_SWAPPED, SECRET_SWAPPED);
  });

  it("after biometric success, uses the stored credentials for the tapped profile id", async () => {
    const savedA = await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
      driverId: "DRV-A",
      useBiometric: true,
      pin: PIN_A,
    });
    await saveDriver({
      userName: "driver.b",
      fullName: "Driver B",
      siteUrl: SITE_B,
      apiKey: KEY_B,
      apiSecret: SECRET_B,
      driverId: "DRV-B",
      driverName: "Driver B",
      pin: PIN_B,
    });
    localAuth.authenticateAsync.mockImplementation(async () => {
      const renderedA = ui.listData.find((item) => item.id === savedA.id);
      renderedA.apiKey = KEY_SWAPPED;
      renderedA.apiSecret = SECRET_SWAPPED;
      renderedA.userName = "driver.swapped";
      renderedA.driverId = "DRV-SWAPPED";
      renderedA.siteUrl = SITE_B;
      const stored = await getProfiles();
      stored.unshift({
        ...stored.find((item) => item.id === savedA.id)!,
        id: "profile-decoy",
        userName: "driver.decoy",
        fullName: "Driver Decoy",
        siteUrl: SITE_B,
        apiKey: KEY_B,
        apiSecret: SECRET_B,
        driverId: "DRV-DECOY",
        pin: PIN_A,
        useBiometric: true,
      });
      await saveProfiles(stored);
      return { success: true };
    });

    const container = await render(<PickerHarness />);
    await press(container, "Driver A");

    expect(ui.session.isUnlocked).toBe(true);
    expect(ui.session.userName).toBe("driver.a");
    expect(ui.session.driverId).toBe("DRV-A");
    expect(getFrappeConfig()).toMatchObject({ siteUrl: SITE_A, apiKey: KEY_A, apiSecret: SECRET_A });
    const headers = await authorizationsFromDriverOperations();
    expect(headers.some((header) => header.includes(KEY_A) && header.includes(SECRET_A))).toBe(true);
    expectNotAuthorizedAs(headers, KEY_SWAPPED, SECRET_SWAPPED);
    expectNotAuthorizedAs(headers, KEY_B, SECRET_B);
  });

  it("Set PIN stores the secret the driver enters, and the picker then requires that secret", async () => {
    const saved = await saveDriver({
      userName: "driver.a",
      fullName: "Driver A",
      siteUrl: SITE_A,
      apiKey: KEY_A,
      apiSecret: SECRET_A,
      driverId: "DRV-A",
    });
    const settings = await render(<SettingsHarness />);
    await act(async () => {
      ui.session.unlockProfile?.(saved);
    });
    await settle();

    await press(settings, "Set PIN");
    const inputs = walk(settings).filter((node) => node.nodeName === "input");
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) {
      const props = ui.inputs.get(input);
      await act(async () => {
        props.onChangeText(PIN_SET);
      });
    }
    await settle();
    for (const input of walk(settings).filter((node) => node.nodeName === "input")) {
      const props = ui.inputs.get(input);
      if (typeof props?.onSubmitEditing === "function") {
        await act(async () => {
          await props.onSubmitEditing();
        });
      }
    }
    await settle();
    const confirm = walk(settings)
      .filter((node) => node.nodeName === "button")
      .find((node) => /save|confirm|done|update/i.test(String(node.textContent || "")));
    if (confirm) {
      await act(async () => {
        await ui.pressHandlers.get(confirm)?.();
      });
      await settle();
    }

    const stored = await getProfiles();
    expect(stored.find((item) => item.id === saved.id)?.pin).toBe(PIN_SET);

    configureFrappeApi("", "", "");
    await act(async () => {
      ui.session.lockProfile?.();
    });
    const picker = await render(<PickerHarness />);
    await press(picker, "Driver A");
    expect(ui.session.isUnlocked).toBe(false);
    expect(getFrappeConfig().apiKey).not.toBe(KEY_A);

    const pinField = inputByPlaceholder(picker, "Enter PIN");
    await act(async () => {
      pinField.onChangeText(PIN_WRONG);
    });
    await settle();
    await press(picker, "Unlock");
    expect(ui.session.isUnlocked).toBe(false);
    expect(getFrappeConfig().apiKey).not.toBe(KEY_A);

    const pinFieldAgain = inputByPlaceholder(picker, "Enter PIN");
    await act(async () => {
      pinFieldAgain.onChangeText(PIN_SET);
    });
    await settle();
    await press(picker, "Unlock");
    expect(ui.session.isUnlocked).toBe(true);
    expect(ui.session.userName).toBe("driver.a");
    expect(getFrappeConfig()).toMatchObject({ siteUrl: SITE_A, apiKey: KEY_A, apiSecret: SECRET_A });
  });

  it("a profile saved from the login screen has no secret and cannot be activated by a tap", async () => {
    installFetch((url) => {
      if (url.includes("get_logged_user")) return jsonResponse({ message: "driver.b@example.test" });
      if (url.includes("/api/resource/User/")) return jsonResponse({ data: { full_name: "Driver B" } });
      if (url.includes("/api/resource/Driver")) return jsonResponse({ data: [] });
      return jsonResponse({ data: [] });
    });
    const login = await render(<LoginHarness />);
    await act(async () => {
      inputByPlaceholder(login, "https://your-site.frappe.cloud").onChangeText(SITE_B);
    });
    await act(async () => {
      inputByPlaceholder(login, "API Key").onChangeText(KEY_B);
    });
    await act(async () => {
      inputByPlaceholder(login, "API Secret").onChangeText(SECRET_B);
    });
    await settle();
    await press(login, "Test Connection");
    await press(login, "Save Profile");

    const stored = await getProfiles();
    const saved = stored.find((item) => item.userName === "driver.b@example.test");
    expect(saved).toBeTruthy();
    expect(saved?.pin).toBeFalsy();
    expect(saved?.useBiometric).toBeFalsy();

    configureFrappeApi("", "", "");
    router.replace.mockClear();
    const picker = await render(<PickerHarness />);
    await press(picker, "Driver B");
    expect(ui.session.isUnlocked).toBe(false);
    expect(ui.session.userName).toBeNull();
    expect(getFrappeConfig().apiKey).not.toBe(KEY_B);
    expect(getFrappeConfig().apiSecret).not.toBe(SECRET_B);
    expect(router.replace.mock.calls.some((call) => call[0] === "/(tabs)")).toBe(false);
    expectNotAuthorizedAs(await authorizationsFromDriverOperations(), KEY_B, SECRET_B);
  });
});
