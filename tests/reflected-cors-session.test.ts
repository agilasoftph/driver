/**
 * Spec for cross-site use of the session cookie.
 *
 * These tests exercise the running API (and a browser for the cross-site
 * calls). They fail while an untrusted page can read credentialed responses
 * or invoke session actions, and they pass once credentialed CORS is limited
 * to the app origin and the session cookie is SameSite=Lax or Strict.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Request } from "express";
import mysql from "mysql2/promise";
import { COOKIE_NAME } from "../shared/const";
import { getSessionCookieOptions } from "../server/_core/cookies";

const APP_ORIGIN = "http://localhost:8081";
const ATTACKER_ORIGIN = "https://evil.example";
const DB_NAME = "driver_cors_test";
const PLACEHOLDER_DB_PASSWORD = "placeholder";
const PLACEHOLDER_JWT_SECRET = "placeholder-jwt-secret";
const PLACEHOLDER_FORGE_KEY = "placeholder-forge-key";
const PLACEHOLDER_OAUTH_CODE = "placeholder-oauth-code";

const ORDINARY = {
  openId: "cors-ordinary-open-id",
  name: "Ordinary User",
  email: "ordinary@example.com",
  loginMethod: "email",
  role: "user" as const,
};
const ADMIN = {
  openId: "cors-admin-open-id",
  name: "Admin User",
  email: "admin@example.com",
  loginMethod: "email",
  role: "admin" as const,
};

type RecordedNotification = { url: string; body: string };

const notifications: RecordedNotification[] = [];
let apiPort = 0;
let apiBase = "";
let httpsBase = "";
let attackerOrigin = "";
let ordinaryToken = "";
let adminToken = "";
let chrome: ChildProcess | null = null;
let chromePort = 0;
let proxy: https.Server | null = null;
const extraServers: http.Server[] = [];

const FORBIDDEN_ORIGINS = [
  ATTACKER_ORIGIN,
  "http://127.0.0.1:9",
  "null",
  "http://localhost:8081.evil.example",
  "http://localhost:80810",
];

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listen(server: http.Server | https.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("expected a TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
}

async function freePort(): Promise<number> {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return port;
}

function requestFor(partial: {
  protocol: string;
  hostname: string;
  headers: Record<string, string | string[]>;
}): Request {
  return partial as unknown as Request;
}

function sameSiteAttribute(setCookie: string): string | undefined {
  return /samesite=([^;]+)/i.exec(setCookie)?.[1]?.trim().toLowerCase();
}

function assertCookieIsFirstParty(setCookie: string) {
  const sameSite = sameSiteAttribute(setCookie);
  expect(["lax", "strict"]).toContain(sameSite);
}

function grantsCredentialedRead(res: Response, origin: string): boolean {
  return (
    res.headers.get("access-control-allow-origin") === origin &&
    res.headers.get("access-control-allow-credentials") === "true"
  );
}

async function callApi(
  urlPath: string,
  init: {
    method?: string;
    origin: string;
    cookie?: string;
    bearer?: string;
    body?: string;
    contentType?: string;
    preflight?: boolean;
    forwardedProto?: string;
  },
): Promise<Response> {
  const headers: Record<string, string> = {
    Origin: init.origin,
    "X-Forwarded-Proto": init.forwardedProto ?? "https",
  };
  if (init.cookie) headers.Cookie = `${COOKIE_NAME}=${init.cookie}`;
  if (init.bearer) headers.Authorization = `Bearer ${init.bearer}`;
  if (init.contentType) headers["Content-Type"] = init.contentType;
  if (init.preflight) {
    headers["Access-Control-Request-Method"] = init.method && init.method !== "OPTIONS" ? init.method : "POST";
    headers["Access-Control-Request-Headers"] = "content-type";
  }
  return fetch(`${apiBase}${urlPath}`, {
    method: init.preflight ? "OPTIONS" : init.method ?? "GET",
    headers,
    body: init.preflight ? undefined : init.body,
    redirect: "manual",
  });
}

type CdpClient = {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  close(): void;
};

function connectCdp(wsUrl: string): Promise<CdpClient> {
  const ws = new WebSocket(wsUrl);
  let next = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("browser debugger connection failed")));
  });
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      result?: unknown;
      error?: { message?: string };
    };
    if (!message.id || !pending.has(message.id)) return;
    const waiter = pending.get(message.id)!;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message || "cdp error"));
    else waiter.resolve(message.result);
  });
  return opened.then(() => ({
    send(method: string, params: Record<string, unknown> = {}) {
      const id = next++;
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      ws.send(JSON.stringify({ id, method, params }));
      return result;
    },
    close() {
      ws.close();
    },
  }));
}

async function browserDebugger() {
  const version = (await fetch(`http://127.0.0.1:${chromePort}/json/version`).then((res) => res.json())) as {
    webSocketDebuggerUrl: string;
  };
  return connectCdp(version.webSocketDebuggerUrl);
}

async function openPage(url: string): Promise<CdpClient> {
  const browser = await browserDebugger();
  const created = (await browser.send("Target.createTarget", { url })) as { targetId: string };
  browser.close();
  for (let attempt = 0; attempt < 50; attempt++) {
    const pages = (await fetch(`http://127.0.0.1:${chromePort}/json/list`).then((res) => res.json())) as Array<{
      id: string;
      webSocketDebuggerUrl: string;
    }>;
    const page = pages.find((entry) => entry.id === created.targetId);
    if (page?.webSocketDebuggerUrl) {
      const client = await connectCdp(page.webSocketDebuggerUrl);
      await client.send("Runtime.enable");
      await client.send("Page.enable");
      await client.send("Network.enable");
      return client;
    }
    await sleep(50);
  }
  throw new Error("browser page did not appear");
}

async function navigate(client: CdpClient, url: string) {
  await client.send("Page.navigate", { url });
  const origin = new URL(url).origin;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const evaluated = await client.send("Runtime.evaluate", {
        expression: "document.readyState + '\\n' + location.href",
        returnByValue: true,
      });
      const value = String(evaluated.result?.value ?? "");
      const [readyState, href] = value.split("\n");
      if (readyState === "complete" && href.startsWith(origin)) return;
    } catch {
      // The page context is replaced while navigation is in progress.
    }
    await sleep(100);
  }
  throw new Error(`browser did not load ${origin}`);
}

async function evaluate<T>(client: CdpClient, expression: string): Promise<T> {
  const evaluated = await client.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (evaluated.exceptionDetails) {
    throw new Error(evaluated.exceptionDetails.text || "browser evaluation failed");
  }
  return evaluated.result?.value as T;
}

async function establishSession(token: string): Promise<CdpClient> {
  const client = await openPage(`${httpsBase}/api/health`);
  await navigate(client, `${httpsBase}/api/health`);
  const established = await evaluate<{ status: number }>(
    client,
    `fetch("/api/auth/session", {
      method: "POST",
      credentials: "include",
      headers: { "authorization": "Bearer " + ${JSON.stringify(token)} }
    }).then((response) => ({ status: response.status }))`,
  );
  expect(established.status).toBe(200);
  return client;
}

async function crossSite<T>(client: CdpClient, expression: string): Promise<T> {
  await navigate(client, `${attackerOrigin}/`);
  return evaluate<T>(client, expression);
}

function crossSiteScript(urlPath: string, method: string, body?: string): string {
  const url = JSON.stringify(`${httpsBase}${urlPath}`);
  const init = body
    ? `{ method: ${JSON.stringify(method)}, credentials: "include", headers: { "content-type": "application/json" }, body: ${JSON.stringify(body)} }`
    : `{ method: ${JSON.stringify(method)}, credentials: "include" }`;
  return `fetch(${url}, ${init}).then(async (response) => ({ status: response.status, body: await response.text() })).catch((error) => ({ error: String(error) }))`;
}

async function sameOriginMe(client: CdpClient): Promise<{ status: number; body: string }> {
  await navigate(client, `${httpsBase}/api/health`);
  return evaluate(
    client,
    `fetch("/api/auth/me", { credentials: "include" }).then(async (response) => ({ status: response.status, body: await response.text() }))`,
  );
}

beforeAll(async () => {
  const connection = await mysql.createConnection({
    host: "127.0.0.1",
    user: "driver_cors",
    password: PLACEHOLDER_DB_PASSWORD,
    database: DB_NAME,
    multipleStatements: true,
  });
  const schema = fs.readFileSync(path.join(process.cwd(), "drizzle/0000_elite_eternals.sql"), "utf8");
  try {
    await connection.query(schema);
  } catch (error) {
    const errno = typeof error === "object" && error && "errno" in error ? Number(error.errno) : 0;
    if (errno !== 1050) throw error;
  }
  await connection.end();

  const oauth = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const url = req.url || "";
      if (url.startsWith("/webdev.v1.WebDevAuthPublicService/ExchangeToken")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accessToken: "placeholder-access-token",
            tokenType: "Bearer",
            expiresIn: 3600,
            scope: "openid",
            idToken: "placeholder-id-token",
          }),
        );
        return;
      }
      if (url.startsWith("/webdev.v1.WebDevAuthPublicService/GetUserInfo")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            openId: "oauth-route-open-id",
            projectId: "test-app",
            name: "OAuth User",
            email: "oauth-route@example.com",
            platform: "email",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end(raw);
    });
  });
  const forge = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      notifications.push({ url: req.url || "", body: raw });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  const oauthPort = await listen(oauth);
  const forgePort = await listen(forge);
  extraServers.push(oauth, forge);

  const attacker = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>attacker</title>");
  });
  const attackerPort = await listen(attacker);
  extraServers.push(attacker);
  attackerOrigin = `http://127.0.0.1:${attackerPort}`;

  apiPort = await freePort();
  process.env.DATABASE_URL = `mysql://driver_cors:${PLACEHOLDER_DB_PASSWORD}@127.0.0.1:3306/${DB_NAME}`;
  process.env.JWT_SECRET = PLACEHOLDER_JWT_SECRET;
  process.env.VITE_APP_ID = "test-app";
  process.env.OWNER_OPEN_ID = ADMIN.openId;
  process.env.OAUTH_SERVER_URL = `http://127.0.0.1:${oauthPort}`;
  process.env.BUILT_IN_FORGE_API_URL = `http://127.0.0.1:${forgePort}`;
  process.env.BUILT_IN_FORGE_API_KEY = PLACEHOLDER_FORGE_KEY;
  process.env.PORT = String(apiPort);
  process.env.NODE_ENV = "development";

  const { upsertUser } = await import("../server/db");
  const { sdk } = await import("../server/_core/sdk");
  await upsertUser(ORDINARY);
  await upsertUser(ADMIN);
  ordinaryToken = await sdk.createSessionToken(ORDINARY.openId, { name: ORDINARY.name });
  adminToken = await sdk.createSessionToken(ADMIN.openId, { name: ADMIN.name });
  await import("../server/_core/index");

  apiBase = `http://127.0.0.1:${apiPort}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const health = await fetch(`${apiBase}/api/health`);
      if (health.ok) break;
    } catch {
      await sleep(100);
    }
    if (attempt === 49) throw new Error("API did not start");
  }

  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "cors-cert-"));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        path.join(certDir, "key.pem"),
        "-out",
        path.join(certDir, "cert.pem"),
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("openssl failed"))));
  });

  proxy = https.createServer(
    {
      key: fs.readFileSync(path.join(certDir, "key.pem")),
      cert: fs.readFileSync(path.join(certDir, "cert.pem")),
    },
    (req, res) => {
      const headers = { ...req.headers, "x-forwarded-proto": "https" };
      const upstream = http.request(
        {
          host: "127.0.0.1",
          port: apiPort,
          method: req.method,
          path: req.url,
          headers,
        },
        (upstreamResponse) => {
          res.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
          upstreamResponse.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    },
  );
  const proxyPort = await listen(proxy);
  httpsBase = `https://localhost:${proxyPort}`;

  chromePort = await freePort();
  chrome = spawn(
    "/usr/bin/google-chrome",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      `--remote-debugging-port=${chromePort}`,
      `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), "chrome-cors-"))}`,
      "--ignore-certificate-errors",
      "--allow-insecure-localhost",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const version = await fetch(`http://127.0.0.1:${chromePort}/json/version`);
      if (version.ok) return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error("Chrome debugger did not start");
}, 60_000);

afterAll(async () => {
  chrome?.kill();
  proxy?.close();
  for (const server of extraServers) server.close();
  const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
  for (const handle of handles) {
    if (handle instanceof http.Server || handle instanceof https.Server) {
      handle.close();
    }
  }
  try {
    const { getDb } = await import("../server/db");
    const db = await getDb();
    const client = (db as unknown as { $client?: { end?: () => Promise<void> } } | null)?.$client;
    await client?.end?.();
  } catch {
    // The pool is closed so the test process can exit.
  }
});

describe("session cookie site policy", () => {
  it("does not mark secure session cookies SameSite=None", () => {
    const httpsOptions = getSessionCookieOptions(
      requestFor({ protocol: "https", hostname: "localhost", headers: {} }),
    );
    const forwardedOptions = getSessionCookieOptions(
      requestFor({
        protocol: "http",
        hostname: "api.example.com",
        headers: { "x-forwarded-proto": "https" },
      }),
    );
    expect(["lax", "strict"]).toContain(httpsOptions.sameSite);
    expect(["lax", "strict"]).toContain(forwardedOptions.sameSite);
  });

  it("sets a first-party cookie when a bearer token establishes a session", async () => {
    const response = await callApi("/api/auth/session", {
      method: "POST",
      origin: APP_ORIGIN,
      bearer: ordinaryToken,
    });
    expect(response.status).toBe(200);
    const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith(`${COOKIE_NAME}=`));
    expect(sessionCookie).toBeDefined();
    assertCookieIsFirstParty(sessionCookie!);
  });

  it("sets a first-party cookie from the web OAuth callback", async () => {
    const state = Buffer.from("http://localhost:8081/callback", "utf8").toString("base64");
    const response = await callApi(`/api/oauth/callback?code=${PLACEHOLDER_OAUTH_CODE}&state=${encodeURIComponent(state)}`, {
      origin: APP_ORIGIN,
    });
    expect(response.status).toBe(302);
    const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith(`${COOKIE_NAME}=`));
    expect(sessionCookie).toBeDefined();
    assertCookieIsFirstParty(sessionCookie!);
  });

  it("sets a first-party cookie from the mobile OAuth exchange", async () => {
    const state = Buffer.from("app://callback", "utf8").toString("base64");
    const response = await callApi(`/api/oauth/mobile?code=${PLACEHOLDER_OAUTH_CODE}&state=${encodeURIComponent(state)}`, {
      origin: APP_ORIGIN,
    });
    expect(response.status).toBe(200);
    const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith(`${COOKIE_NAME}=`));
    expect(sessionCookie).toBeDefined();
    assertCookieIsFirstParty(sessionCookie!);
  });

  it("clears the session with the same first-party cookie policy", async () => {
    const direct = await callApi("/api/auth/logout", {
      method: "POST",
      origin: APP_ORIGIN,
      cookie: ordinaryToken,
    });
    const trpc = await callApi("/api/trpc/auth.logout", {
      method: "POST",
      origin: APP_ORIGIN,
      cookie: ordinaryToken,
      contentType: "application/json",
      body: JSON.stringify({ json: null }),
    });
    const clearingSite: string[] = [];
    for (const [name, response] of [
      ["POST /api/auth/logout", direct],
      ["POST /api/trpc/auth.logout", trpc],
    ] as const) {
      expect(response.status).toBe(200);
      const clearing = response.headers.getSetCookie().find((value) => value.startsWith(`${COOKIE_NAME}=`));
      clearingSite.push(`${name}:${sameSiteAttribute(clearing ?? "") ?? "missing"}`);
    }
    expect(clearingSite.filter((entry) => !entry.endsWith(":lax") && !entry.endsWith(":strict"))).toEqual([]);
  });
});

describe("credentialed CORS allowlist", () => {
  const routes: Array<{ path: string; method: string; cookie?: "ordinary" | "admin"; bearer?: boolean; body?: string }> = [
    { path: "/api/health", method: "GET" },
    { path: "/api/auth/me", method: "GET", cookie: "ordinary" },
    { path: "/api/auth/logout", method: "POST", cookie: "ordinary" },
    { path: "/api/auth/session", method: "POST", bearer: true },
    { path: "/api/oauth/callback", method: "GET" },
    { path: "/api/oauth/mobile", method: "GET" },
    { path: "/api/trpc/auth.me", method: "GET", cookie: "ordinary" },
    {
      path: "/api/trpc/auth.logout",
      method: "POST",
      cookie: "ordinary",
      body: JSON.stringify({ json: null }),
    },
    {
      path: "/api/trpc/system.notifyOwner",
      method: "POST",
      cookie: "admin",
      body: JSON.stringify({ json: { title: "header-check", content: "header-check" } }),
    },
    { path: "/manus-storage/folder/file", method: "GET" },
  ];

  it("does not allow an untrusted origin to read credentialed responses", async () => {
    const exposed: string[] = [];
    for (const origin of FORBIDDEN_ORIGINS) {
      for (const route of routes) {
        const token = route.cookie === "admin" ? adminToken : ordinaryToken;
        const response = await callApi(route.path, {
          method: route.method,
          origin,
          cookie: route.cookie ? token : undefined,
          bearer: route.bearer ? token : undefined,
          contentType: route.body ? "application/json" : undefined,
          body: route.body,
        });
        if (grantsCredentialedRead(response, origin)) {
          exposed.push(`${route.method} ${route.path} from ${origin}`);
        }

        const preflight = await callApi(route.path, {
          method: route.method,
          origin,
          preflight: true,
        });
        if (grantsCredentialedRead(preflight, origin)) {
          exposed.push(`OPTIONS ${route.path} from ${origin}`);
        }
      }
    }
    expect(exposed).toEqual([]);
  });

  it("keeps credentialed reads for the app origin", async () => {
    const response = await callApi("/api/auth/me", {
      origin: APP_ORIGIN,
      cookie: ordinaryToken,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
    const body = (await response.json()) as { user: { email: string; openId: string } };
    expect(body.user.email).toBe(ORDINARY.email);
    expect(body.user.openId).toBe(ORDINARY.openId);
  });
});

describe("cross-site browser session use", () => {
  it("does not let an attacker page read the signed-in account", async () => {
    const client = await establishSession(ordinaryToken);
    try {
      const direct = await crossSite<{ status?: number; body?: string; error?: string }>(
        client,
        crossSiteScript("/api/auth/me", "GET"),
      );
      const trpc = await crossSite<{ status?: number; body?: string; error?: string }>(
        client,
        crossSiteScript("/api/trpc/auth.me", "GET"),
      );
      const reads: Array<[string, { body?: string; error?: string }]> = [
        ["GET /api/auth/me", direct],
        ["GET /api/trpc/auth.me", trpc],
      ];
      const leaks = reads.filter(([, result]) => {
        const visible = `${result.body ?? ""} ${result.error ?? ""}`;
        return visible.includes(ORDINARY.email) || visible.includes(ORDINARY.openId);
      });
      expect(leaks.map(([requestPath]) => requestPath)).toEqual([]);
    } finally {
      client.close();
    }
  });

  async function expectLogoutDoesNotEndSession(path: string, body?: string) {
    const client = await establishSession(ordinaryToken);
    try {
      await crossSite(client, crossSiteScript(path, "POST", body));
      const still = await sameOriginMe(client);
      expect(still.status).toBe(200);
      expect(still.body).toContain(ORDINARY.email);
    } finally {
      client.close();
    }
  }

  it("does not let an attacker page sign the user out through POST /api/auth/logout", async () => {
    await expectLogoutDoesNotEndSession("/api/auth/logout");
  });

  it("does not let an attacker page sign the user out through auth.logout", async () => {
    await expectLogoutDoesNotEndSession("/api/trpc/auth.logout", JSON.stringify({ json: null }));
  });

  it("does not let an attacker page send an owner notification as an admin", async () => {
    notifications.length = 0;
    const client = await establishSession(adminToken);
    const title = "cross-site owner alert";
    const content = "sent from an untrusted page";
    try {
      await crossSite(
        client,
        crossSiteScript(
          "/api/trpc/system.notifyOwner",
          "POST",
          JSON.stringify({ json: { title, content } }),
        ),
      );
      const delivered = notifications.some((entry) => entry.body.includes(title) && entry.body.includes(content));
      expect(delivered).toBe(false);
    } finally {
      client.close();
    }
  });

  it("still rejects owner notification from a signed-in non-admin", async () => {
    notifications.length = 0;
    const response = await callApi("/api/trpc/system.notifyOwner", {
      method: "POST",
      origin: APP_ORIGIN,
      cookie: ordinaryToken,
      contentType: "application/json",
      body: JSON.stringify({ json: { title: "ordinary", content: "ordinary" } }),
    });
    expect(response.status).toBe(403);
    expect(notifications).toHaveLength(0);
  });
});
