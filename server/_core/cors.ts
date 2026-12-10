import type { NextFunction, Request, Response } from "express";
import { ENV } from "./env";
import { isSecureRequest } from "./cookies";

const DEV_APP_ORIGINS = ["http://localhost:8081", "http://127.0.0.1:8081"];
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function configuredOrigins(): Set<string> {
  const origins = new Set<string>();
  const explicit = [
    ...(process.env.CORS_ALLOWED_ORIGINS ?? "").split(","),
    process.env.EXPO_WEB_PREVIEW_URL ?? "",
    process.env.EXPO_PACKAGER_PROXY_URL ?? "",
  ];
  for (const entry of explicit) {
    const origin = entry.trim() ? normalizeOrigin(entry.trim()) : null;
    if (origin) origins.add(origin);
  }
  if (!ENV.isProduction) {
    for (const origin of DEV_APP_ORIGINS) origins.add(origin);
  }
  return origins;
}

/**
 * Origins of the API itself and of the Expo web app served beside it.
 * The web app runs on the "8081-" sibling of the API host
 * (e.g. 8081-xxx.example.com for 3000-xxx.example.com).
 */
function requestOrigins(req: Request): string[] {
  const host = req.headers.host;
  if (!host) return [];
  const scheme = isSecureRequest(req) ? "https" : "http";
  const origins = [`${scheme}://${host}`];
  const sibling = host.replace(/^\d+-/, "8081-");
  if (sibling !== host) origins.push(`${scheme}://${sibling}`);
  return origins
    .map((origin) => normalizeOrigin(origin))
    .filter((origin): origin is string => origin !== null);
}

export function isAllowedOrigin(origin: string, req: Request): boolean {
  const normalized = normalizeOrigin(origin);
  if (!normalized || normalized !== origin.replace(/\/$/, "")) return false;
  return (
    configuredOrigins().has(normalized) ||
    requestOrigins(req).includes(normalized)
  );
}

export function corsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  res.vary("Origin");
  const origin = req.headers.origin;
  const allowed = typeof origin === "string" && isAllowedOrigin(origin, req);

  if (allowed) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, OPTIONS",
    );
    res.header(
      "Access-Control-Allow-Headers",
      "Origin, X-Requested-With, Content-Type, Accept, Authorization",
    );
    res.header("Access-Control-Allow-Credentials", "true");
  }

  if (req.method === "OPTIONS") {
    res.sendStatus(allowed || origin === undefined ? 204 : 403);
    return;
  }

  // Browsers send simple cross-origin POSTs without a preflight, so refuse
  // state-changing requests from origins that are not ours.
  if (origin !== undefined && !allowed && !SAFE_METHODS.has(req.method)) {
    res.status(403).json({ error: "Origin not allowed" });
    return;
  }

  next();
}
