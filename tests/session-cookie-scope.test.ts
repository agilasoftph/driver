/**
 * Session cookies issued by login must not be sent to other hosts that only
 * share the registrable parent of the API host.
 *
 * These tests fail while login still scopes the cookie at that parent. A
 * host-only cookie, or a domain that does not cover unrelated hosts, passes.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import https, { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import { COOKIE_NAME } from "../shared/const";

type StoredUser = Record<string, unknown>;

vi.mock("../server/db", () => {
  const users = new Map<string, StoredUser>();
  (globalThis as { __sessionUsers?: Map<string, StoredUser> }).__sessionUsers = users;
  return {
    async upsertUser(user: {
      openId: string;
      name?: string | null;
      email?: string | null;
      loginMethod?: string | null;
      role?: "user" | "admin";
      lastSignedIn?: Date;
    }) {
      const existing = users.get(user.openId);
      let role = (existing?.role as string | undefined) ?? "user";
      if (user.role !== undefined) role = user.role;
      else if (user.openId === process.env.OWNER_OPEN_ID) role = "admin";
      users.set(user.openId, {
        id: existing?.id ?? users.size + 1,
        openId: user.openId,
        name: user.name !== undefined ? user.name : (existing?.name ?? null),
        email: user.email !== undefined ? user.email : (existing?.email ?? null),
        loginMethod:
          user.loginMethod !== undefined ? user.loginMethod : (existing?.loginMethod ?? null),
        role,
        createdAt: existing?.createdAt ?? new Date(),
        updatedAt: new Date(),
        lastSignedIn: user.lastSignedIn ?? existing?.lastSignedIn ?? new Date(),
      });
    },
    async getUserByOpenId(openId: string) {
      return users.get(openId);
    },
  };
});

function storedUsers(): Map<string, StoredUser> {
  const users = (globalThis as { __sessionUsers?: Map<string, StoredUser> }).__sessionUsers;
  if (!users) throw new Error("user store missing");
  return users;
}

type Probe = { who: string; host: string; hasSession: boolean };

const PARENT = "manuspre.test";
const VICTIM = `3000-victim.${PARENT}`;
const OTHER_SANDBOX = `3000-other.${PARENT}`;
const UNRELATED = `evil.${PARENT}`;
const FOUR_LABEL_VICTIM = `3000-sandbox.us.${PARENT}`;

let oauthServer: HttpServer;
let forgeServer: HttpServer;
let apiServer: HttpsServer;
let port = 0;
let chrome: ChildProcess | undefined;
let cdp: Cdp | undefined;
let sessionId = "";
const probes: Probe[] = [];
let victimToken: string | undefined;
const notifications: Array<{ title: string; content: string }> = [];
let oauthUser = {
  openId: "victim-open-id",
  name: "Victim User",
  email: "victim@example.test",
  platform: "email",
};

function chromeBinary(): string {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/local/bin/google-chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((value): value is string => Boolean(value));
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error("A Chrome or Chromium binary is required");
  return found;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

function readSession(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const prefix = `${COOKIE_NAME}=`;
    if (trimmed.startsWith(prefix)) return decodeURIComponent(trimmed.slice(prefix.length));
  }
  return undefined;
}

function setCookieAttributes(header: string | string[] | undefined): string {
  const headers = Array.isArray(header) ? header : header ? [header] : [];
  const session = headers.find((value) => value.startsWith(`${COOKIE_NAME}=`));
  if (!session) return "";
  return session
    .split(";")
    .slice(1)
    .map((part) => part.trim())
    .join("; ");
}

class Cdp {
  private next = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private waiters: Array<(message: Record<string, unknown>) => void> = [];

  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (typeof message.id === "number" && this.pending.has(message.id)) {
        const waiter = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        if (message.error) {
          const error = message.error as { message?: string };
          waiter.reject(new Error(error.message || "cdp error"));
        } else {
          waiter.resolve(message.result);
        }
        return;
      }
      for (const waiter of this.waiters) waiter(message);
    });
  }

  send(method: string, params: Record<string, unknown> = {}, targetSession?: string): Promise<unknown> {
    const id = this.next++;
    const payload: Record<string, unknown> = { id, method, params };
    if (targetSession) payload.sessionId = targetSession;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }

  waitFor(predicate: (message: Record<string, unknown>) => boolean, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter !== onMessage);
        reject(new Error("timed out waiting for browser event"));
      }, timeoutMs);
      const onMessage = (message: Record<string, unknown>) => {
        if (!predicate(message)) return;
        clearTimeout(timer);
        this.waiters = this.waiters.filter((waiter) => waiter !== onMessage);
        resolve();
      };
      this.waiters.push(onMessage);
    });
  }
}

async function request(
  host: string,
  path: string,
  method = "GET",
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = https.request(
      {
        host: "127.0.0.1",
        port,
        servername: host,
        method,
        path,
        headers: { ...headers, Host: `${host}:${port}` },
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    outgoing.on("error", reject);
    if (body) outgoing.write(body);
    outgoing.end();
  });
}

function startOAuthServer(): Promise<HttpServer> {
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url || "";
      res.setHeader("content-type", "application/json");
      if (url.includes("ExchangeToken")) {
        res.end(
          JSON.stringify({
            accessToken: "oauth-access-placeholder",
            tokenType: "Bearer",
            expiresIn: 3600,
            scope: "openid",
            idToken: "id-token-placeholder",
          }),
        );
        return;
      }
      if (url.includes("GetUserInfo")) {
        res.end(
          JSON.stringify({
            openId: oauthUser.openId,
            projectId: "test-app",
            name: oauthUser.name,
            email: oauthUser.email,
            platform: oauthUser.platform,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function startForgeServer(): Promise<HttpServer> {
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if ((req.url || "").includes("SendNotification")) {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          title: string;
          content: string;
        };
        notifications.push({ title: payload.title, content: payload.content });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function navigate(url: string): Promise<void> {
  if (!cdp) throw new Error("browser not started");
  const loaded = cdp.waitFor(
    (message) => message.method === "Page.loadEventFired" && message.sessionId === sessionId,
    15000,
  );
  await cdp.send("Page.navigate", { url }, sessionId);
  await loaded;
}

async function waitForProbe(who: string): Promise<Probe> {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    const found = probes.find((probe) => probe.who === who);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`browser never requested ${who}; saw ${probes.map((probe) => probe.who).join(",")}`);
}

async function clearBrowserCookies(): Promise<void> {
  if (!cdp) throw new Error("browser not started");
  await cdp.send("Network.clearBrowserCookies", {}, sessionId);
  victimToken = undefined;
  probes.length = 0;
}

describe("session cookie parent-domain scope", () => {
  beforeAll(async () => {
    oauthServer = await startOAuthServer();
    forgeServer = await startForgeServer();
    const oauthAddress = oauthServer.address();
    const forgeAddress = forgeServer.address();
    if (!oauthAddress || typeof oauthAddress === "string") throw new Error("oauth port missing");
    if (!forgeAddress || typeof forgeAddress === "string") throw new Error("forge port missing");

    process.env.JWT_SECRET = "test-only-placeholder";
    process.env.VITE_APP_ID = "test-app";
    process.env.OWNER_OPEN_ID = "owner-open-id";
    process.env.OAUTH_SERVER_URL = `http://127.0.0.1:${oauthAddress.port}`;
    process.env.BUILT_IN_FORGE_API_URL = `http://127.0.0.1:${forgeAddress.port}`;
    process.env.BUILT_IN_FORGE_API_KEY = "placeholder-key";
    process.env.EXPO_WEB_PREVIEW_URL = "https://example.invalid/after-login";

    const { registerOAuthRoutes } = await import("../server/_core/oauth");
    const { createContext } = await import("../server/_core/context");
    const { appRouter } = await import("../server/routers");
    const { createExpressMiddleware } = await import("@trpc/server/adapters/express");

    const app = express();
    app.use(express.json());
    registerOAuthRoutes(app);
    app.use(
      "/api/trpc",
      createExpressMiddleware({
        router: appRouter,
        createContext,
      }),
    );
    app.get("/probe", (req, res) => {
      const who = typeof req.query.who === "string" ? req.query.who : "";
      const token = readSession(req.headers.cookie);
      if (who.startsWith("victim") && token) victimToken = token;
      probes.push({ who, host: req.hostname, hasSession: Boolean(token) });
      res.status(200).type("html").send("<!doctype html><title>probe</title>");
    });

    const dir = mkdtempSync(join(tmpdir(), "cookie-scope-"));
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=manuspre.test",
      "-addext",
      "subjectAltName=DNS:*.manuspre.test,DNS:*.us.manuspre.test,DNS:manuspre.test",
    ]);

    apiServer = createHttpsServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      app,
    );
    await new Promise<void>((resolve) => {
      apiServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = apiServer.address();
    if (!address || typeof address === "string") throw new Error("api port missing");
    port = address.port;

    const debugPort = await freePort();
    const userData = mkdtempSync(join(tmpdir(), "chrome-cookie-scope-"));
    chrome = spawn(
      chromeBinary(),
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-first-run",
        "--disable-sync",
        "--ignore-certificate-errors",
        "--host-resolver-rules=MAP * 127.0.0.1",
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userData}`,
      ],
      { stdio: "ignore" },
    );

    let version: { webSocketDebuggerUrl: string } | undefined;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
        version = (await response.json()) as { webSocketDebuggerUrl: string };
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!version) throw new Error("Chrome DevTools did not start");

    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("devtools socket failed")));
    });
    cdp = new Cdp(ws);
    const target = (await cdp.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
    const attached = (await cdp.send("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    })) as { sessionId: string };
    sessionId = attached.sessionId;
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Network.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);

    // Keep the middleware import used. createContext is referenced by the route above.
    void createContext;
  }, 60000);

  afterAll(async () => {
    chrome?.kill("SIGKILL");
    await new Promise<void>((resolve) => apiServer?.close(() => resolve()));
    await new Promise<void>((resolve) => oauthServer?.close(() => resolve()));
    await new Promise<void>((resolve) => forgeServer?.close(() => resolve()));
  });

  async function browserLogin(victimHost: string, pathAndQuery: string): Promise<void> {
    storedUsers().clear();
    notifications.length = 0;
    await clearBrowserCookies();
    process.env.EXPO_WEB_PREVIEW_URL = `https://${victimHost}:${port}/probe?who=victim`;
    await navigate(`https://${victimHost}:${port}${pathAndQuery}`);
    if (!probes.some((probe) => probe.who === "victim")) {
      await navigate(`https://${victimHost}:${port}/probe?who=victim`);
    }
    await waitForProbe("victim");
  }

  async function openHost(host: string, who: string): Promise<Probe> {
    await navigate(`https://${host}:${port}/probe?who=${who}`);
    return waitForProbe(who);
  }

  async function replayProfile(token: string): Promise<{ status: number; openId: string | null }> {
    const response = await request(VICTIM, "/api/auth/me", "GET", {
      Authorization: `Bearer ${token}`,
    });
    let openId: string | null = null;
    try {
      openId = JSON.parse(response.body)?.user?.openId ?? null;
    } catch {
      openId = null;
    }
    return { status: response.status, openId };
  }

  it("does not send the OAuth callback session cookie to another sandbox", async () => {
    oauthUser = { ...oauthUser, openId: "victim-open-id" };
    const state = Buffer.from(`https://${VICTIM}:${port}/api/oauth/callback`, "utf8").toString("base64");
    const issued = await request(
      VICTIM,
      `/api/oauth/callback?code=placeholder-code&state=${encodeURIComponent(state)}`,
    );
    expect(issued.status).toBe(302);
    expect(setCookieAttributes(issued.headers["set-cookie"])).toContain("HttpOnly");

    await browserLogin(VICTIM, `/api/oauth/callback?code=placeholder-code&state=${encodeURIComponent(state)}`);
    const victim = probes.find((probe) => probe.who === "victim");
    expect(victim?.hasSession).toBe(true);
    expect(victimToken).toBeTruthy();

    const profile = await replayProfile(victimToken!);
    expect(profile.status).toBe(200);
    expect(profile.openId).toBe("victim-open-id");

    const sibling = await openHost(OTHER_SANDBOX, "sibling");
    const unrelated = await openHost(UNRELATED, "unrelated");
    expect(sibling.hasSession).toBe(false);
    expect(unrelated.hasSession).toBe(false);
  }, 60000);

  it("does not send the mobile login session cookie to another sandbox", async () => {
    oauthUser = { ...oauthUser, openId: "victim-open-id" };
    const state = Buffer.from(`https://${VICTIM}:${port}/api/oauth/mobile`, "utf8").toString("base64");
    await browserLogin(VICTIM, `/api/oauth/mobile?code=placeholder-code&state=${encodeURIComponent(state)}`);
    expect(probes.find((probe) => probe.who === "victim")?.hasSession).toBe(true);

    const sibling = await openHost(OTHER_SANDBOX, "sibling");
    expect(sibling.hasSession).toBe(false);
  }, 60000);

  it("does not send the bearer session-establishment cookie to another sandbox", async () => {
    oauthUser = { ...oauthUser, openId: "victim-open-id" };
    const state = Buffer.from(`https://${VICTIM}:${port}/api/oauth/mobile`, "utf8").toString("base64");
    const mobile = await request(
      VICTIM,
      `/api/oauth/mobile?code=placeholder-code&state=${encodeURIComponent(state)}`,
    );
    expect(mobile.status).toBe(200);
    const issued = JSON.parse(mobile.body) as { app_session_id?: string };
    expect(typeof issued.app_session_id).toBe("string");

    await clearBrowserCookies();
    await navigate(`https://${VICTIM}:${port}/probe?who=warmup`);
    await waitForProbe("warmup");
    await cdp!.send(
      "Runtime.evaluate",
      { expression: "window.__sessionToken = " + JSON.stringify(issued.app_session_id) },
      sessionId,
    );
    const result = (await cdp!.send(
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression:
          "fetch('/api/auth/session', { method: 'POST', credentials: 'include', headers: { Authorization: 'Bearer ' + window.__sessionToken, 'Content-Type': 'application/json' }, body: '{}' }).then((response) => response.status)",
      },
      sessionId,
    )) as { result?: { value?: number }; exceptionDetails?: unknown };
    if (result.exceptionDetails) throw new Error("session establish failed");
    expect(result.result?.value).toBe(200);

    await navigate(`https://${VICTIM}:${port}/probe?who=victim`);
    const victim = await waitForProbe("victim");
    expect(victim.hasSession).toBe(true);
    const sibling = await openHost(OTHER_SANDBOX, "sibling");
    expect(sibling.hasSession).toBe(false);
  }, 60000);

  it("does not send a four-label host session cookie to the registrable parent", async () => {
    oauthUser = { ...oauthUser, openId: "victim-open-id" };
    const state = Buffer.from(`https://${FOUR_LABEL_VICTIM}:${port}/api/oauth/callback`, "utf8").toString(
      "base64",
    );
    await browserLogin(
      FOUR_LABEL_VICTIM,
      `/api/oauth/callback?code=placeholder-code&state=${encodeURIComponent(state)}`,
    );
    expect(probes.find((probe) => probe.who === "victim")?.hasSession).toBe(true);
    const sibling = await openHost(UNRELATED, "sibling");
    expect(sibling.hasSession).toBe(false);
  }, 60000);

  it("keeps an owner session able to call profile and notify only from the API host", async () => {
    oauthUser = { ...oauthUser, openId: "owner-open-id", name: "Owner User" };
    const state = Buffer.from(`https://${VICTIM}:${port}/api/oauth/callback`, "utf8").toString("base64");
    await browserLogin(VICTIM, `/api/oauth/callback?code=placeholder-code&state=${encodeURIComponent(state)}`);
    expect(victimToken).toBeTruthy();
    const profile = await replayProfile(victimToken!);
    expect(profile).toEqual({ status: 200, openId: "owner-open-id" });

    const notify = await request(VICTIM, "/api/trpc/system.notifyOwner", "POST", {
      Authorization: `Bearer ${victimToken}`,
      "content-type": "application/json",
    }, JSON.stringify({ json: { title: "Ping", content: "Owned session" } }));
    expect(notify.status).toBe(200);
    expect(notifications).toEqual([{ title: "Ping", content: "Owned session" }]);

    const sibling = await openHost(OTHER_SANDBOX, "sibling");
    expect(sibling.hasSession).toBe(false);
  }, 60000);
});
