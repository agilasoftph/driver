/**
 * Authorization spec for run sheet reads and shipment updates.
 *
 * The active driver is the unlocked profile (AsyncStorage keys written by
 * unlockProfile). A document name taken from the route must not be displayed
 * or written unless that same document's driver is the active profile's
 * driver id. The stand-in ERP below follows Frappe v15.72.0 resource rules
 * with no User Permission rows: doctype read/write allows every document,
 * and list filters are whatever the client sends.
 */
import http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configureFrappeApi,
  fetchRunSheetBundle,
  fetchRunSheets,
  updateLegFields,
  updateRunSheetStatus,
  uploadFile,
} from "../lib/frappe-api";
import {
  addPendingChange,
  addPendingStatusChange,
  applyLocalChange,
  applyLocalStatusChange,
  getCachedBundle,
  refreshBundle,
  syncPendingChanges,
  syncPendingStatusChanges,
} from "../lib/offline-store";

const ACTIVE_DRIVER = "DRV-SELF";
const OTHER_DRIVER = "DRV-OTHER";
const API_KEY = "placeholder-key";
const API_SECRET = "placeholder-secret";
const OTHER_PICK = "99 Other Pickup Road";
const OTHER_DROP = "100 Other Dropoff Road";
const OTHER_CARGO = "Other driver cargo";
const OTHER_SIGNED = "Other Signer";
const SELF_PICK = "1 Self Pickup Road";

const { storage, storageWrites } = vi.hoisted(() => ({
  storage: {} as Record<string, string>,
  storageWrites: [] as { key: string; value: string }[],
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: (key: string) => Promise.resolve(storage[key] ?? null),
    setItem: (key: string, value: string) => {
      storageWrites.push({ key, value });
      storage[key] = value;
      return Promise.resolve();
    },
    removeItem: (key: string) => {
      delete storage[key];
      return Promise.resolve();
    },
    getAllKeys: () => Promise.resolve(Object.keys(storage)),
  },
}));

type Sheet = {
  name: string;
  status: string;
  driver: string;
  driver_name: string;
  posting_date: string;
  route: string;
  vehicle: string;
  modified: string;
};

type Leg = {
  name: string;
  parent: string;
  parenttype: string;
  idx: number;
  status: string;
  pick_address: string;
  drop_address: string;
  cargo_description: string;
  pick_signed_by: string;
  drop_signed_by: string;
  pick_notes: string;
  drop_notes: string;
  start_date: string;
  end_date: string;
  pick_latitude?: number;
  pick_longitude?: number;
  drop_latitude?: number;
  drop_longitude?: number;
};

type Mutation = { method: string; path: string; body: unknown };

const world = {
  sheets: {} as Record<string, Sheet>,
  legs: {} as Record<string, Leg>,
  mutations: [] as Mutation[],
  legListParents: [] as string[],
  raceReads: 0,
  raceDriver: ACTIVE_DRIVER,
};

function seedWorld() {
  world.mutations = [];
  world.legListParents = [];
  world.raceReads = 0;
  world.raceDriver = ACTIVE_DRIVER;
  world.sheets = {
    "RS-SELF": sheet("RS-SELF", ACTIVE_DRIVER, "Dispatched"),
    "RS-OTHER": sheet("RS-OTHER", OTHER_DRIVER, "Dispatched"),
    "RS-RACE": sheet("RS-RACE", ACTIVE_DRIVER, "Dispatched"),
    "RS-ALIAS": sheet("RS-ALIAS", OTHER_DRIVER, "Dispatched"),
  };
  world.legs = {
    "LEG-SELF": leg("LEG-SELF", "RS-SELF", SELF_PICK, "2 Self Dropoff Road", "Self cargo"),
    "LEG-OTHER": leg("LEG-OTHER", "RS-OTHER", OTHER_PICK, OTHER_DROP, OTHER_CARGO),
  };
}

function sheet(name: string, driver: string, status: string): Sheet {
  return {
    name,
    status,
    driver,
    driver_name: driver,
    posting_date: "2026-01-01",
    route: `${driver} route`,
    vehicle: "VAN-1",
    modified: "2026-01-01 00:00:00",
  };
}

function leg(name: string, parent: string, pick: string, drop: string, cargo: string): Leg {
  return {
    name,
    parent,
    parenttype: "Transport Run Sheet",
    idx: 1,
    status: "Pending",
    pick_address: pick,
    drop_address: drop,
    cargo_description: cargo,
    pick_signed_by: parent === "RS-OTHER" ? OTHER_SIGNED : "",
    drop_signed_by: "",
    pick_notes: "",
    drop_notes: "",
    start_date: "",
    end_date: "",
  };
}

function sheetForRead(name: string): Sheet | undefined {
  const doc = world.sheets[name];
  if (!doc) return undefined;
  if (name === "RS-ALIAS") {
    // Loaded record is not the document the path names.
    return sheet("RS-SELF", ACTIVE_DRIVER, "Dispatched");
  }
  if (name === "RS-RACE") {
    const seen = world.raceDriver;
    world.raceReads += 1;
    if (world.raceReads === 1) world.raceDriver = OTHER_DRIVER;
    return { ...doc, driver: seen };
  }
  return { ...doc };
}

function applyFilters<T extends Record<string, unknown>>(rows: T[], raw: string | null): T[] {
  if (!raw) return rows;
  const filters = JSON.parse(raw) as unknown[];
  return rows.filter((row) =>
    filters.every((entry) => {
      if (!Array.isArray(entry)) return true;
      const field = String(entry.length === 4 ? entry[1] : entry[0]);
      const op = String(entry.length === 4 ? entry[2] : entry[1]);
      const value = entry.length === 4 ? entry[3] : entry[2];
      if (op === "=") return row[field] === value;
      return true;
    }),
  );
}

let baseUrl = "";
let server: http.Server;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    const auth = req.headers.authorization;
    if (auth !== `token ${API_KEY}:${API_SECRET}`) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ exc_type: "PermissionError" }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    if (rawBody && req.headers["content-type"]?.includes("application/json")) {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    }

    if (path === "/api/method/upload_file" && req.method === "POST") {
      world.mutations.push({ method: "POST", path, body: { upload: true } });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: { file_url: "/files/pod.jpg" } }));
      return;
    }

    const prefix = "/api/resource/";
    if (!path.startsWith(prefix)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    const doctype = slash === -1 ? rest : rest.slice(0, slash);
    const name = slash === -1 ? "" : rest.slice(slash + 1);

    if (doctype === "Transport Run Sheet" && req.method === "GET" && !name) {
      const rows = applyFilters(
        Object.values(world.sheets).map((row) => ({ ...row })),
        url.searchParams.get("filters"),
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: rows }));
      return;
    }

    if (doctype === "Transport Run Sheet" && req.method === "GET" && name) {
      const doc = sheetForRead(name);
      if (!doc) {
        res.writeHead(404);
        res.end(JSON.stringify({ data: null }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: doc }));
      return;
    }

    if (doctype === "Transport Run Sheet" && req.method === "PUT" && name) {
      const doc = world.sheets[name];
      world.mutations.push({ method: "PUT", path, body });
      if (!doc) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (name === "RS-RACE") doc.driver = world.raceDriver;
      Object.assign(doc, body);
      doc.name = name;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: doc }));
      return;
    }

    if (doctype === "Transport Leg" && req.method === "GET" && !name) {
      const filters = url.searchParams.get("filters");
      const parsed = filters ? (JSON.parse(filters) as unknown[]) : [];
      for (const entry of parsed) {
        if (Array.isArray(entry) && entry[0] === "parent") world.legListParents.push(String(entry[2]));
      }
      const rows = applyFilters(
        Object.values(world.legs).map((row) => ({ ...row })),
        filters,
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: rows }));
      return;
    }

    if (doctype === "Transport Leg" && req.method === "GET" && name) {
      const doc = world.legs[name];
      if (!doc) {
        res.writeHead(404);
        res.end(JSON.stringify({ data: null }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ...doc } }));
      return;
    }

    if (doctype === "Transport Leg" && req.method === "PUT" && name) {
      const doc = world.legs[name];
      world.mutations.push({ method: "PUT", path, body });
      if (!doc) {
        res.writeHead(404);
        res.end();
        return;
      }
      Object.assign(doc, body);
      doc.name = name;
      const parent = world.sheets[doc.parent];
      if (doc.parenttype && parent) parent.modified = "2026-01-02 00:00:00";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: doc }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

beforeEach(() => {
  for (const key of Object.keys(storage)) delete storage[key];
  storageWrites.length = 0;
  seedWorld();
  storage.driver_profiles = JSON.stringify([
    {
      id: "profile_self",
      siteUrl: baseUrl,
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      userName: "driver.self@example.com",
      fullName: "Self Driver",
      driverName: "Self",
      driverId: ACTIVE_DRIVER,
      avatarColor: "#000000",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
  storage.active_profile_id = "profile_self";
  configureFrappeApi(baseUrl, API_KEY, API_SECRET);
});

function foreignLeak(value: string): boolean {
  return [OTHER_PICK, OTHER_DROP, OTHER_CARGO, OTHER_SIGNED].some((secret) => value.includes(secret));
}

describe("run sheet authorization", () => {
  it("returns only the filtered driver from the list the run sheet screen requests", async () => {
    const rows = await fetchRunSheets(ACTIVE_DRIVER);
    expect(rows.map((row) => row.name).sort()).toEqual(["RS-RACE", "RS-SELF"]);
  });

  it("returns other drivers from the same list endpoint when the client omits the driver filter", async () => {
    const rows = await fetchRunSheets();
    expect(rows.map((row) => row.name).sort()).toEqual(["RS-ALIAS", "RS-OTHER", "RS-RACE", "RS-SELF"]);
  });

  it("loads the active driver's bundle, including that driver's stop address", async () => {
    const bundle = await fetchRunSheetBundle("RS-SELF");
    expect(bundle.doc.driver).toBe(ACTIVE_DRIVER);
    expect(bundle.doc.name).toBe("RS-SELF");
    expect(bundle.legs.map((legRow) => legRow.pick_address)).toEqual([SELF_PICK]);
    expect(foreignLeak(JSON.stringify(bundle))).toBe(false);
  });

  it("does not return another driver's addresses, cargo, or signature fields for a route name", async () => {
    await expect(fetchRunSheetBundle("RS-OTHER")).rejects.toThrow();
    expect(world.legListParents).not.toContain("RS-OTHER");
    expect(storageWrites.some((write) => write.key === "offline_bundle_RS-OTHER" || foreignLeak(write.value))).toBe(false);
  });

  it("does not cache another driver's bundle when the detail screen refreshes that route name", async () => {
    await expect(refreshBundle("RS-OTHER")).rejects.toThrow();
    expect(await getCachedBundle("RS-OTHER")).toBeNull();
    expect(world.legListParents).not.toContain("RS-OTHER");
    expect(world.mutations).toEqual([]);
  });

  it("does not treat a document with a different name as authorization for the requested route", async () => {
    await expect(fetchRunSheetBundle("RS-ALIAS")).rejects.toThrow();
    await expect(updateRunSheetStatus("RS-ALIAS", "Completed")).rejects.toThrow();
    expect(world.sheets["RS-ALIAS"].status).toBe("Dispatched");
    expect(world.sheets["RS-ALIAS"].driver).toBe(OTHER_DRIVER);
    expect(world.mutations).toEqual([]);
  });

  it("updates the active driver's run sheet status and leaves every other sheet unchanged", async () => {
    await updateRunSheetStatus("RS-SELF", "In-Progress");
    expect(world.sheets["RS-SELF"].status).toBe("In-Progress");
    expect(world.sheets["RS-OTHER"].status).toBe("Dispatched");
    expect(world.mutations.map((mutation) => `${mutation.method} ${mutation.path}`)).toEqual([
      "PUT /api/resource/Transport Run Sheet/RS-SELF",
    ]);
  });

  it("does not mark another driver's run sheet in progress, complete, or on hold", async () => {
    await expect(updateRunSheetStatus("RS-OTHER", "In-Progress")).rejects.toThrow();
    await expect(updateRunSheetStatus("RS-OTHER", "Completed")).rejects.toThrow();
    await expect(updateRunSheetStatus("RS-OTHER", "Hold")).rejects.toThrow();
    expect(world.sheets["RS-OTHER"].status).toBe("Dispatched");
    expect(world.mutations).toEqual([]);
  });

  it("does not write a status when the document driver changes after the authorizing read", async () => {
    await expect(updateRunSheetStatus("RS-RACE", "Completed")).rejects.toThrow();
    expect(world.sheets["RS-RACE"].status).toBe("Dispatched");
    expect(world.raceReads).toBeGreaterThanOrEqual(2);
    expect(world.mutations).toEqual([]);
  });

  it("writes proof-of-delivery fields on the active driver's stop", async () => {
    await updateLegFields("LEG-SELF", { pick_notes: "left at dock", pick_signed_by: "Self" });
    expect(world.legs["LEG-SELF"].pick_notes).toBe("left at dock");
    expect(world.legs["LEG-OTHER"].pick_notes).toBe("");
    expect(world.mutations.map((mutation) => mutation.path)).toEqual(["/api/resource/Transport Leg/LEG-SELF"]);
  });

  it("does not overwrite another driver's notes, signature, GPS, or timestamps", async () => {
    await expect(
      updateLegFields("LEG-OTHER", {
        pick_signed_by: "Forged",
        drop_signed_by: "Forged",
        pick_notes: "forged pickup",
        drop_notes: "forged drop",
        pick_latitude: 1,
        pick_longitude: 2,
        drop_latitude: 3,
        drop_longitude: 4,
        start_date: "2026-02-01T00:00:00.000Z",
        end_date: "2026-02-01T01:00:00.000Z",
      }),
    ).rejects.toThrow();
    expect(world.legs["LEG-OTHER"].drop_notes).toBe("");
    expect(world.legs["LEG-OTHER"].pick_signed_by).toBe(OTHER_SIGNED);
    expect(world.sheets["RS-OTHER"].modified).toBe("2026-01-01 00:00:00");
    expect(world.mutations).toEqual([]);
  });

  it("does not upload a file onto another driver's stop", async () => {
    await expect(uploadFile("file:///tmp/pod.jpg", "Transport Leg", "LEG-OTHER", "drop_photo")).rejects.toThrow();
    expect(world.mutations).toEqual([]);
  });

  it("uploads a file onto the active driver's stop", async () => {
    const url = await uploadFile("file:///tmp/pod.jpg", "Transport Leg", "LEG-SELF", "drop_photo");
    expect(url).toBe("/files/pod.jpg");
    expect(world.mutations.map((mutation) => mutation.path)).toEqual(["/api/method/upload_file"]);
  });

  it("does not queue a status change for another driver's run sheet", async () => {
    await expect(
      addPendingStatusChange({
        runSheetName: "RS-OTHER",
        status: "Completed",
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
    ).rejects.toThrow();
    expect(storageWrites.some((write) => write.value.includes("RS-OTHER"))).toBe(false);
    expect(storage.pending_status_changes ?? "").not.toContain("RS-OTHER");
  });

  it("does not queue field changes for another driver's stop", async () => {
    await expect(
      addPendingChange({
        id: "change-other",
        legName: "LEG-OTHER",
        runSheetName: "RS-OTHER",
        timestamp: "2026-01-01T00:00:00.000Z",
        changes: { drop_notes: "forged", end_date: "2026-02-01T00:00:00.000Z" },
        synced: false,
      }),
    ).rejects.toThrow();
    expect(storageWrites.some((write) => write.value.includes("LEG-OTHER") || write.value.includes("RS-OTHER"))).toBe(false);
  });

  it("does not sync a queued status onto another driver's run sheet", async () => {
    storage.pending_status_changes = JSON.stringify([
      { runSheetName: "RS-OTHER", status: "Completed", timestamp: "2026-01-01T00:00:00.000Z" },
    ]);
    const synced = await syncPendingStatusChanges();
    expect(synced).toBe(0);
    expect(world.sheets["RS-OTHER"].status).toBe("Dispatched");
    expect(world.mutations).toEqual([]);
  });

  it("does not sync queued proof-of-delivery fields or photos onto another driver's stop", async () => {
    storage.offline_pending_changes = JSON.stringify([
      {
        id: "change-other",
        legName: "LEG-OTHER",
        runSheetName: "RS-OTHER",
        timestamp: "2026-01-01T00:00:00.000Z",
        changes: { drop_notes: "forged", drop_signed_by: "Forged", end_date: "2026-02-01T00:00:00.000Z" },
        photoUri: "file:///tmp/pod.jpg",
        photoType: "drop",
        synced: false,
      },
    ]);
    const synced = await syncPendingChanges();
    expect(synced).toBe(0);
    expect(world.legs["LEG-OTHER"].drop_notes).toBe("");
    expect(world.mutations).toEqual([]);
  });

  it("does not apply a local status or field change to another driver's cached bundle", async () => {
    storage["offline_bundle_RS-OTHER"] = JSON.stringify({
      doc: sheet("RS-OTHER", OTHER_DRIVER, "Dispatched"),
      legs: [leg("LEG-OTHER", "RS-OTHER", OTHER_PICK, OTHER_DROP, OTHER_CARGO)],
    });
    storageWrites.length = 0;
    await expect(applyLocalStatusChange("RS-OTHER", "Completed")).rejects.toThrow();
    await expect(
      applyLocalChange("RS-OTHER", "LEG-OTHER", { drop_notes: "forged", drop_signed_by: "Forged" }),
    ).rejects.toThrow();
    const cached = await getCachedBundle("RS-OTHER");
    expect(cached?.doc.status).toBe("Dispatched");
    expect(cached?.legs[0].drop_notes).toBe("");
    expect(storageWrites.some((write) => write.value.includes("Completed") || write.value.includes("forged"))).toBe(false);
  });
});
