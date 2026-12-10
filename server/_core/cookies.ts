import type { CookieOptions, Request, Response } from "express";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function isIpAddress(host: string) {
  // Basic IPv4 check and IPv6 presence detection.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  return host.includes(":");
}

function isSecureRequest(req: Request) {
  if (req.protocol === "https") return true;

  const forwardedProto = req.headers["x-forwarded-proto"];
  if (!forwardedProto) return false;

  const protoList = Array.isArray(forwardedProto) ? forwardedProto : forwardedProto.split(",");

  return protoList.some((proto) => proto.trim().toLowerCase() === "https");
}

/**
 * Parent domain that older releases used as the session cookie Domain
 * (e.g. "3000-xxx.manuspre.computer" -> ".manuspre.computer"). That scope is
 * shared with every other host under the parent, so it is only used to expire
 * those cookies, never to issue new ones.
 */
function getLegacyParentDomain(hostname: string | undefined): string | undefined {
  if (!hostname || LOCAL_HOSTS.has(hostname) || isIpAddress(hostname)) {
    return undefined;
  }

  const parts = hostname.split(".");
  if (parts.length < 3) {
    return undefined;
  }

  return "." + parts.slice(-2).join(".");
}

/**
 * Options for the session cookie. No Domain attribute is set, so the browser
 * keeps the cookie host-only and sends it back only to the API host that
 * issued it, not to sibling hosts under the same parent domain.
 */
export function getSessionCookieOptions(
  req: Request,
): Pick<CookieOptions, "domain" | "httpOnly" | "path" | "sameSite" | "secure"> {
  return {
    httpOnly: true,
    path: "/",
    sameSite: "none",
    secure: isSecureRequest(req),
  };
}

/**
 * Expire any session cookie a browser still holds at the legacy parent-domain
 * scope, so it stops being sent to other hosts under that parent.
 */
export function clearLegacySessionCookie(req: Request, res: Response, name: string): void {
  const domain = getLegacyParentDomain(req.hostname?.replace(/\.$/, "").toLowerCase());
  if (!domain) return;
  try {
    res.clearCookie(name, { ...getSessionCookieOptions(req), domain, maxAge: -1 });
  } catch {
    // A host that cannot form a valid Domain never held a legacy cookie to expire.
  }
}
