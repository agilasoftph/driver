import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Spec for credential storage.
 *
 * These tests fail while driver profiles persist the Frappe API key, API secret,
 * or PIN in AsyncStorage (browser local storage on web; the same plaintext string
 * on native). They pass once those secrets are absent from that store, native
 * builds keep the API key and secret in the platform secure store, a stored PIN
 * cannot be replayed as the PIN, and the Android manifest ships with backup off.
 */

const { platform, secureStore, alerts } = vi.hoisted(() => ({
  platform: { OS: "ios" as string },
  secureStore: new Map<string, string>(),
  alerts: [] as unknown[],
}));

vi.mock("react-native", () => {
  // The mock factory is hoisted above imports, so it cannot use the file's React import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require("react");
  function host(tag: string) {
    return function Host(props: Record<string, unknown>) {
      const { children, onPress, onChangeText, placeholder } = props;
      return React.createElement(
        tag,
        {
          placeholder,
          ref: (node: Record<string, unknown> | null) => {
            if (!node) return;
            if (typeof onPress === "function") node.__press = onPress;
            if (typeof onChangeText === "function") node.__change = onChangeText;
            if (typeof placeholder === "string") node.__placeholder = placeholder;
          },
        },
        children,
      );
    };
  }
  return {
    Platform: platform,
    AppState: { addEventListener: () => ({ remove() {} }) },
    Alert: { alert: (...args: unknown[]) => { alerts.push(args); } },
    StyleSheet: { create: (styles: unknown) => styles, absoluteFillObject: {}, flatten: (s: unknown) => s },
    View: host("div"),
    Text: host("span"),
    TextInput: host("input"),
    TouchableOpacity: host("button"),
    ScrollView: host("div"),
    KeyboardAvoidingView: host("div"),
    ActivityIndicator: () => null,
    StatusBar: () => null,
    FlatList: ({
      data,
      renderItem,
      keyExtractor,
      ListEmptyComponent,
    }: {
      data?: unknown[];
      renderItem: (info: { item: unknown; index: number }) => React.ReactNode;
      keyExtractor?: (item: unknown) => string;
      ListEmptyComponent?: React.ReactNode;
    }) => {
      if (!data || data.length === 0) return React.createElement("div", null, ListEmptyComponent);
      return React.createElement(
        "div",
        null,
        data.map((item, index) =>
          React.createElement(
            React.Fragment,
            { key: keyExtractor ? keyExtractor(item) : String(index) },
            renderItem({ item, index }),
          ),
        ),
      );
    },
  };
});

vi.mock("expo-local-authentication", () => ({
  hasHardwareAsync: vi.fn(async () => false),
  isEnrolledAsync: vi.fn(async () => false),
  authenticateAsync: vi.fn(async () => ({ success: false })),
}));

vi.mock("expo-secure-store", () => {
  function assertKey(key: string) {
    // Same key rule as expo-secure-store 15.0.8 build/SecureStore.js.
    if (typeof key !== "string" || !/^[\w.-]+$/.test(key)) {
      throw new Error(
        "Invalid key provided to SecureStore. Keys must not be empty and contain only alphanumeric characters, \".\", \"-\", and \"_\".",
      );
    }
  }
  return {
    AFTER_FIRST_UNLOCK: "AFTER_FIRST_UNLOCK",
    WHEN_UNLOCKED: "WHEN_UNLOCKED",
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: "WHEN_UNLOCKED_THIS_DEVICE_ONLY",
    isAvailableAsync: async () => platform.OS !== "web",
    getItemAsync: async (key: string) => {
      if (platform.OS === "web") {
        throw new TypeError("ExpoSecureStore.getValueWithKeyAsync is not a function");
      }
      assertKey(key);
      return secureStore.get(key) ?? null;
    },
    setItemAsync: async (key: string, value: string) => {
      // Web builds ship ExpoSecureStore as an empty module (expo-secure-store 15.0.8 build/ExpoSecureStore.web.js).
      if (platform.OS === "web") {
        throw new TypeError("ExpoSecureStore.setValueWithKeyAsync is not a function");
      }
      assertKey(key);
      if (typeof value !== "string") {
        throw new Error("Invalid value provided to SecureStore. Values must be strings.");
      }
      secureStore.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      if (platform.OS === "web") {
        throw new TypeError("ExpoSecureStore.deleteValueWithKeyAsync is not a function");
      }
      assertKey(key);
      secureStore.delete(key);
    },
  };
});

vi.mock("expo-router", () => ({
  useRouter: () => router,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("@expo/vector-icons/MaterialIcons", () => ({
  default: () => null,
}));

const router = {
  back: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
};

const API_KEY = "placeholder-api-key";
const API_SECRET = "placeholder-api-secret";
const ROTATED_KEY = "placeholder-rotated-key";
const UPDATED_SECRET = "placeholder-rotated-secret";
const SECOND_KEY = "placeholder-second-key";
const SECOND_SECRET = "placeholder-second-secret";
const PIN = "placeholder-pin";
const SITE = "https://erp.example.test";

class MemoryStorage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.items.has(key) ? this.items.get(key)! : null;
  }
  setItem(key: string, value: string) {
    // Web Storage stores the DOMString it is given. AsyncStorage's web backend
    // passes its value through with no extra encoding.
    this.items.set(String(key), String(value));
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  clear() {
    this.items.clear();
  }
  snapshot() {
    return [...this.items.entries()].map(([key, value]) => `${key}=${value}`).join("\n");
  }
}

const storage = new MemoryStorage();

function installBrowserStubs() {
  const document = {
    nodeType: 9,
    documentElement: null as ReturnType<typeof createElement> | null,
    head: null as ReturnType<typeof createElement> | null,
    body: null as ReturnType<typeof createElement> | null,
    defaultView: globalThis,
    createElement,
    createElementNS: (_ns: string, tag: string) => createElement(tag),
    createTextNode: (text: string) => ({
      nodeType: 3,
      textContent: String(text),
      nodeValue: String(text),
      childNodes: [] as unknown[],
      ownerDocument: null as unknown,
    }),
    createComment: () => ({ nodeType: 8, textContent: "" }),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  function createElement(tag: string) {
    const node: Record<string, unknown> = {
      tagName: String(tag).toUpperCase(),
      nodeName: String(tag).toUpperCase(),
      nodeType: 1,
      childNodes: [] as Record<string, unknown>[],
      style: {},
      attributes: {} as Record<string, string>,
      parentNode: null,
      ownerDocument: document,
      namespaceURI: "http://www.w3.org/1999/xhtml",
      appendChild(child: Record<string, unknown>) {
        child.parentNode = node;
        (node.childNodes as Record<string, unknown>[]).push(child);
        return child;
      },
      removeChild(child: Record<string, unknown>) {
        node.childNodes = (node.childNodes as Record<string, unknown>[]).filter((entry) => entry !== child);
        return child;
      },
      insertBefore(child: Record<string, unknown>, ref: Record<string, unknown> | null) {
        child.parentNode = node;
        const list = node.childNodes as Record<string, unknown>[];
        const index = ref ? list.indexOf(ref) : -1;
        if (index < 0) list.push(child);
        else list.splice(index, 0, child);
        return child;
      },
      setAttribute(name: string, value: string) {
        (node.attributes as Record<string, string>)[name] = String(value);
      },
      removeAttribute(name: string) {
        delete (node.attributes as Record<string, string>)[name];
      },
      getAttribute(name: string) {
        return (node.attributes as Record<string, string>)[name] ?? null;
      },
      addEventListener() {},
      removeEventListener() {},
      setAttributeNS() {},
      hasAttribute() {
        return false;
      },
      focus() {},
      blur() {},
    };
    return node;
  }
  document.documentElement = createElement("html");
  document.head = createElement("head");
  document.body = createElement("body");
  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);
  globalThis.document = document as unknown as Document;
  globalThis.window = globalThis as unknown as Window & typeof globalThis;
  (globalThis.window as unknown as { document: unknown }).document = document;
  (globalThis as unknown as { localStorage: MemoryStorage }).localStorage = storage;
  (globalThis.window as unknown as { localStorage: MemoryStorage }).localStorage = storage;
  function HTMLElement() {}
  function Element() {}
  function Node() {}
  function HTMLIFrameElement() {}
  globalThis.HTMLElement = HTMLElement as unknown as typeof globalThis.HTMLElement;
  globalThis.Element = Element as unknown as typeof globalThis.Element;
  globalThis.Node = Node as unknown as typeof globalThis.Node;
  globalThis.HTMLIFrameElement = HTMLIFrameElement as unknown as typeof globalThis.HTMLIFrameElement;
  (globalThis.window as unknown as { HTMLIFrameElement: unknown }).HTMLIFrameElement = HTMLIFrameElement;
  globalThis.getComputedStyle = () => ({}) as CSSStyleDeclaration;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}

installBrowserStubs();

function encodings(value: string) {
  return [
    value,
    Buffer.from(value, "utf8").toString("base64"),
    Buffer.from(value, "utf8").toString("base64url"),
    Buffer.from(value, "utf8").toString("hex"),
    encodeURIComponent(value),
    [...value].reverse().join(""),
  ];
}

function durableAsyncStorage() {
  return storage.snapshot();
}

function assertAbsentFromAsyncStorage(secret: string) {
  const blob = durableAsyncStorage();
  for (const encoded of encodings(secret)) {
    expect(blob, `AsyncStorage still contains ${encoded === secret ? "the secret" : "a reversible encoding of the secret"}`).not.toContain(encoded);
  }
}

function secureValues() {
  return [...secureStore.values()];
}

async function attackerAuthorizationFromAsyncStorage(): Promise<string | null> {
  const { configureFrappeApi, fetchRunSheets } = await import("../lib/frappe-api");
  const raw = storage.getItem("driver_profiles");
  if (!raw) return null;
  let profiles: { siteUrl?: string; apiKey?: string; apiSecret?: string }[];
  try {
    profiles = JSON.parse(raw);
  } catch {
    return null;
  }
  const profile = profiles.find((entry) => entry.apiKey || entry.apiSecret);
  if (!profile?.apiKey || !profile.apiSecret) return null;
  configureFrappeApi(profile.siteUrl || SITE, profile.apiKey, profile.apiSecret);
  let authorization: string | null = null;
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    authorization = headers.get("authorization");
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ data: [] }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    await fetchRunSheets();
  } finally {
    vi.unstubAllGlobals();
  }
  return authorization;
}

function textOf(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const record = node as { nodeType?: number; textContent?: string; childNodes?: unknown[] };
  if (record.nodeType === 3) return record.textContent ?? "";
  const children = record.childNodes ?? [];
  if (children.length === 0) return typeof record.textContent === "string" ? record.textContent : "";
  return children.map((child) => textOf(child)).join("");
}

function walk(node: unknown, visit: (node: Record<string, unknown>) => void) {
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  visit(record);
  const children = record.childNodes;
  if (Array.isArray(children)) {
    for (const child of children) walk(child, visit);
  }
}

function findPressable(root: Record<string, unknown>, label: string) {
  let match: (() => void) | undefined;
  walk(root, (node) => {
    if (typeof node.__press === "function" && textOf(node).includes(label)) {
      match = node.__press as () => void;
    }
  });
  return match;
}

function findInput(root: Record<string, unknown>, placeholder: string) {
  let match: ((value: string) => void) | undefined;
  walk(root, (node) => {
    if (typeof node.__change === "function" && node.__placeholder === placeholder) {
      match = node.__change as (value: string) => void;
    }
  });
  return match;
}

let root: Root | null = null;
let host: Record<string, unknown> | null = null;

async function render(node: React.ReactNode) {
  host = document.createElement("div") as unknown as Record<string, unknown>;
  (document.body as unknown as { appendChild: (n: unknown) => void }).appendChild(host);
  root = createRoot(host as unknown as Element);
  await act(async () => {
    root!.render(node);
  });
  return host;
}

beforeEach(() => {
  storage.clear();
  secureStore.clear();
  alerts.length = 0;
  router.back.mockClear();
  router.push.mockClear();
  router.replace.mockClear();
  platform.OS = "ios";
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
});

describe("driver profile secrets in durable storage", () => {
  it("does not persist the API key or secret when a profile is added from the login screen", async () => {
    const { AuthProvider } = await import("../lib/auth-context");
    const LoginScreen = (await import("../app/login")).default;
    const fetchMock = vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes("get_logged_user")) {
        return { ok: true, status: 200, statusText: "OK", json: async () => ({ data: "driver.user@example.test" }) };
      }
      if (target.includes("/api/resource/User/")) {
        return { ok: true, status: 200, statusText: "OK", json: async () => ({ data: { full_name: "Driver Example" } }) };
      }
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ data: [] }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const tree = await render(React.createElement(AuthProvider, null, React.createElement(LoginScreen)));
      const siteInput = findInput(tree, "https://your-site.frappe.cloud");
      const keyInput = findInput(tree, "API Key");
      const secretInput = findInput(tree, "API Secret");
      expect(siteInput, textOf(tree)).toBeTypeOf("function");
      expect(keyInput, textOf(tree)).toBeTypeOf("function");
      expect(secretInput, textOf(tree)).toBeTypeOf("function");
      await act(async () => {
        siteInput?.(SITE);
        keyInput?.(API_KEY);
        secretInput?.(API_SECRET);
      });
      const testConnection = findPressable(tree, "Test Connection");
      expect(testConnection, textOf(tree)).toBeTypeOf("function");
      await act(async () => {
        await testConnection?.();
      });
      expect(alerts, JSON.stringify(alerts)).toEqual([]);
      const saveProfile = findPressable(tree, "Save Profile");
      expect(saveProfile, textOf(tree)).toBeTypeOf("function");
      await act(async () => {
        await saveProfile?.();
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(alerts, JSON.stringify(alerts)).toEqual([]);
    expect(router.back).toHaveBeenCalled();
    assertAbsentFromAsyncStorage(API_KEY);
    assertAbsentFromAsyncStorage(API_SECRET);
    expect(secureValues().some((value) => value.includes(API_KEY))).toBe(true);
    expect(secureValues().some((value) => value.includes(API_SECRET))).toBe(true);
    expect(await attackerAuthorizationFromAsyncStorage()).not.toBe(`token ${API_KEY}:${API_SECRET}`);
  });

  it("does not persist secrets on the web build, where the secure store module is empty", async () => {
    platform.OS = "web";
    const { addProfile } = await import("../lib/profile-manager");
    await addProfile({
      siteUrl: SITE,
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      userName: "driver.user@example.test",
      fullName: "Driver Example",
      driverName: "Driver Example",
      driverId: "DRV-1",
      pin: PIN,
    });
    assertAbsentFromAsyncStorage(API_KEY);
    assertAbsentFromAsyncStorage(API_SECRET);
    assertAbsentFromAsyncStorage(PIN);
    expect(secureStore.size).toBe(0);
    expect(await attackerAuthorizationFromAsyncStorage()).not.toBe(`token ${API_KEY}:${API_SECRET}`);
  });

  it("keeps updated credentials and a replaced profile out of AsyncStorage", async () => {
    const { addProfile, updateProfile, removeProfile } = await import("../lib/profile-manager");
    const first = await addProfile({
      siteUrl: SITE,
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      userName: "driver.user@example.test",
      fullName: "Driver Example",
      driverName: "Driver Example",
      driverId: "DRV-1",
    });
    const second = await addProfile({
      siteUrl: "https://other.example.test",
      apiKey: SECOND_KEY,
      apiSecret: SECOND_SECRET,
      userName: "other.user@example.test",
      fullName: "Other Driver",
      driverName: "Other Driver",
      driverId: "DRV-2",
    });
    await updateProfile(first.id, { apiKey: ROTATED_KEY, apiSecret: UPDATED_SECRET });
    await removeProfile(second.id);
    assertAbsentFromAsyncStorage(API_KEY);
    assertAbsentFromAsyncStorage(API_SECRET);
    assertAbsentFromAsyncStorage(UPDATED_SECRET);
    assertAbsentFromAsyncStorage(SECOND_KEY);
    assertAbsentFromAsyncStorage(SECOND_SECRET);
    assertAbsentFromAsyncStorage(ROTATED_KEY);
    expect(secureValues().some((value) => value.includes(UPDATED_SECRET))).toBe(true);
    expect(secureValues().some((value) => value.includes(SECOND_SECRET))).toBe(false);
  });

  it("stores credential changes from the session in the secure store only", async () => {
    const { AuthProvider, useAuth } = await import("../lib/auth-context");
    const { addProfile } = await import("../lib/profile-manager");
    const profile = await addProfile({
      siteUrl: SITE,
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      userName: "driver.user@example.test",
      fullName: "Driver Example",
      driverName: "Driver Example",
      driverId: "DRV-1",
    });
    let authApi: ReturnType<typeof useAuth> | null = null;
    function Grab() {
      authApi = useAuth();
      return null;
    }
    await render(React.createElement(AuthProvider, null, React.createElement(Grab)));
    await act(async () => {
      authApi!.unlockProfile(profile);
    });
    await act(async () => {
      await authApi!.updateCredentials(SITE, ROTATED_KEY, UPDATED_SECRET);
      await authApi!.updateProfilePin(profile.id, PIN);
      authApi!.lockProfile();
    });
    assertAbsentFromAsyncStorage(API_SECRET);
    assertAbsentFromAsyncStorage(UPDATED_SECRET);
    assertAbsentFromAsyncStorage(PIN);
    assertAbsentFromAsyncStorage(ROTATED_KEY);
    expect(secureValues().some((value) => value.includes(UPDATED_SECRET))).toBe(true);
    expect(secureValues().some((value) => value.includes(PIN))).toBe(false);
    expect(await attackerAuthorizationFromAsyncStorage()).not.toBe(`token ${ROTATED_KEY}:${UPDATED_SECRET}`);
  });

  it("does not accept the stored PIN string as the PIN on the profile picker", async () => {
    const { AuthProvider } = await import("../lib/auth-context");
    const { SessionTimeoutProvider } = await import("../lib/session-timeout");
    const { addProfile, getProfiles } = await import("../lib/profile-manager");
    const ProfilePicker = (await import("../app/profile-picker")).default;
    await addProfile({
      siteUrl: SITE,
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      userName: "driver.user@example.test",
      fullName: "Driver Example",
      driverName: "Driver Example",
      driverId: "DRV-1",
      pin: PIN,
    });
    const stored = (await getProfiles()).find((profile) => profile.fullName === "Driver Example");
    expect(stored?.pin).not.toBe(PIN);
    assertAbsentFromAsyncStorage(PIN);
    expect(secureValues().some((value) => value.includes(PIN))).toBe(false);
    const tree = await render(
      React.createElement(
        AuthProvider,
        null,
        React.createElement(SessionTimeoutProvider, null, React.createElement(ProfilePicker)),
      ),
    );
    await act(async () => {
      findPressable(tree, "Driver Example")?.();
    });
    const storedPin = stored?.pin ?? "";
    await act(async () => {
      findInput(tree, "Enter PIN")?.(storedPin);
    });
    await act(async () => {
      findPressable(tree, "Unlock")?.();
    });
    expect(router.replace).not.toHaveBeenCalled();
    await act(async () => {
      findInput(tree, "Enter PIN")?.(PIN);
    });
    await act(async () => {
      findPressable(tree, "Unlock")?.();
    });
    expect(router.replace).toHaveBeenCalledWith("/(tabs)");
  });
});

describe("android backup of the profile database", () => {
  it("compiles the Android manifest with backup disabled", async () => {
    const path = await import("path");
    const { getConfig } = await import("@expo/config");
    const { withAndroidExpoPlugins } = await import("@expo/prebuild-config");
    const { compileModsAsync } = await import("@expo/config-plugins");
    const { getAllowBackupFromManifest } = await import("@expo/config-plugins/build/android/AllowBackup.js");
    const projectRoot = path.resolve(__dirname, "..");
    const { exp } = getConfig(projectRoot, {
      skipSDKVersionRequirement: true,
      isModdedConfig: true,
    });
    const config = withAndroidExpoPlugins(exp, {
      package: exp.android?.package ?? "space.manus.driver",
      projectRoot,
    });
    const compiled = await compileModsAsync(config, {
      projectRoot,
      introspect: true,
      platforms: ["android"],
    });
    const manifest = compiled._internal?.modResults?.android?.manifest;
    expect(manifest, "prebuild did not produce an Android manifest").toBeTruthy();
    expect(getAllowBackupFromManifest(manifest)).toBe(false);
  });
});
