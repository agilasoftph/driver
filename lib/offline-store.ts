import AsyncStorage from "@react-native-async-storage/async-storage";
import type { RunSheet, RunSheetBundle, TransportLeg, PendingChange, PendingStatusChange } from "./types";
import { fetchRunSheets, fetchRunSheetBundle } from "./frappe-api";

const KEYS = {
  runSheets: "offline_run_sheets",
  pending: "offline_pending_changes",
  statusChanges: "pending_status_changes",
  lastSync: "last_sync_time",
  bundlePrefix: "offline_bundle_",
  cacheOwner: "offline_cache_owner",
};

const isShipmentKey = (key: string) => key === KEYS.runSheets || key.startsWith(KEYS.bundlePrefix);

// Bumped whenever the shipment cache changes hands (profile lock or unlock). A write that
// started under an older epoch belongs to a session that no longer exists and is dropped.
let cacheEpoch = 0;
let cacheReady: Promise<void> = Promise.resolve();

function enqueueCacheTask(task: () => Promise<void>): Promise<void> {
  const run = cacheReady.then(task, task);
  cacheReady = run.catch(() => undefined);
  return run;
}

async function removeShipmentRecords(): Promise<void> {
  const keys = await AsyncStorage.getAllKeys();
  const shipmentKeys = keys.filter(isShipmentKey);
  if (shipmentKeys.length > 0) await AsyncStorage.multiRemove(shipmentKeys);
}

/** Removes cached run sheets and bundles and drops any cache write still in flight. */
export function clearShipmentCache(): Promise<void> {
  cacheEpoch += 1;
  return enqueueCacheTask(async () => {
    await removeShipmentRecords();
    await AsyncStorage.removeItem(KEYS.cacheOwner);
  });
}

/** Hands the shipment cache to a profile, discarding records another profile left behind. */
export function claimShipmentCache(profileId: string): Promise<void> {
  cacheEpoch += 1;
  return enqueueCacheTask(async () => {
    const owner = await AsyncStorage.getItem(KEYS.cacheOwner);
    if (owner && owner !== profileId) await removeShipmentRecords();
    await AsyncStorage.setItem(KEYS.cacheOwner, profileId);
  });
}

async function readShipment<T>(key: string): Promise<T | null> {
  await cacheReady;
  const raw = await AsyncStorage.getItem(key);
  return raw ? JSON.parse(raw) : null;
}

async function writeShipment(key: string, value: unknown, epoch: number): Promise<boolean> {
  await cacheReady;
  if (epoch !== cacheEpoch) return false;
  await AsyncStorage.setItem(key, JSON.stringify(value));
  return true;
}

export async function getCachedRunSheets(): Promise<RunSheet[]> {
  return (await readShipment<RunSheet[]>(KEYS.runSheets)) ?? [];
}

export async function cacheRunSheets(sheets: RunSheet[], epoch = cacheEpoch): Promise<void> {
  await writeShipment(KEYS.runSheets, sheets, epoch);
}

export async function refreshRunSheets(driverId?: string): Promise<RunSheet[]> {
  const epoch = cacheEpoch;
  const sheets = await fetchRunSheets(driverId);
  if (!(await writeShipment(KEYS.runSheets, sheets, epoch))) throw new Error("Shipment cache is locked");
  return sheets;
}

export async function getCachedBundle(name: string): Promise<RunSheetBundle | null> {
  return readShipment<RunSheetBundle>(KEYS.bundlePrefix + name);
}

export async function cacheBundle(name: string, bundle: RunSheetBundle, epoch = cacheEpoch): Promise<void> {
  await writeShipment(KEYS.bundlePrefix + name, bundle, epoch);
}

export async function refreshBundle(name: string): Promise<RunSheetBundle> {
  const epoch = cacheEpoch;
  const bundle = await fetchRunSheetBundle(name);
  if (!(await writeShipment(KEYS.bundlePrefix + name, bundle, epoch))) throw new Error("Shipment cache is locked");
  return bundle;
}

/** Finds a leg in the cached bundles, checking `isCurrent` after every storage read. */
export async function findCachedLeg(
  legName: string,
  isCurrent: () => boolean,
): Promise<{ bundle: RunSheetBundle; leg: TransportLeg } | null> {
  await cacheReady;
  if (!isCurrent()) return null;
  const keys = await AsyncStorage.getAllKeys();
  for (const key of keys) {
    if (!isCurrent()) return null;
    if (!key.startsWith(KEYS.bundlePrefix)) continue;
    const raw = await AsyncStorage.getItem(key);
    if (!isCurrent()) return null;
    if (!raw) continue;
    const bundle: RunSheetBundle = JSON.parse(raw);
    const leg = bundle.legs.find((l) => l.name === legName);
    if (leg) return { bundle, leg };
  }
  return null;
}

export async function getPendingChanges(): Promise<PendingChange[]> {
  const raw = await AsyncStorage.getItem(KEYS.pending);
  return raw ? JSON.parse(raw) : [];
}

export async function addPendingChange(change: PendingChange): Promise<void> {
  const existing = await getPendingChanges();
  existing.push(change);
  await AsyncStorage.setItem(KEYS.pending, JSON.stringify(existing));
}

export async function removePendingChange(id: string): Promise<void> {
  const existing = await getPendingChanges();
  await AsyncStorage.setItem(KEYS.pending, JSON.stringify(existing.filter((c) => c.id !== id)));
}

export async function clearSyncedChanges(): Promise<void> {
  const existing = await getPendingChanges();
  await AsyncStorage.setItem(KEYS.pending, JSON.stringify(existing.filter((c) => !c.synced)));
}

export async function applyLocalChange(runSheetName: string, legName: string, changes: Partial<TransportLeg>): Promise<void> {
  const epoch = cacheEpoch;
  const bundle = await getCachedBundle(runSheetName);
  if (!bundle) return;
  const legIdx = bundle.legs.findIndex((l) => l.name === legName);
  if (legIdx >= 0) {
    bundle.legs[legIdx] = { ...bundle.legs[legIdx], ...changes };
    await cacheBundle(runSheetName, bundle, epoch);
  }
}

export async function getPendingStatusChanges(): Promise<PendingStatusChange[]> {
  const raw = await AsyncStorage.getItem(KEYS.statusChanges);
  return raw ? JSON.parse(raw) : [];
}

export async function addPendingStatusChange(change: PendingStatusChange): Promise<void> {
  const existing = await getPendingStatusChanges();
  const idx = existing.findIndex((c) => c.runSheetName === change.runSheetName);
  if (idx >= 0) existing[idx] = change;
  else existing.push(change);
  await AsyncStorage.setItem(KEYS.statusChanges, JSON.stringify(existing));
}

export async function removePendingStatusChange(runSheetName: string): Promise<void> {
  const existing = await getPendingStatusChanges();
  await AsyncStorage.setItem(KEYS.statusChanges, JSON.stringify(existing.filter((c) => c.runSheetName !== runSheetName)));
}

export async function applyLocalStatusChange(runSheetName: string, newStatus: string): Promise<void> {
  const epoch = cacheEpoch;
  const sheets = await getCachedRunSheets();
  const sheetIdx = sheets.findIndex((s) => s.name === runSheetName);
  if (sheetIdx >= 0) { sheets[sheetIdx].status = newStatus; await cacheRunSheets(sheets, epoch); }
  const bundle = await getCachedBundle(runSheetName);
  if (bundle) { bundle.doc.status = newStatus; await cacheBundle(runSheetName, bundle, epoch); }
}

export async function syncPendingChanges(): Promise<number> {
  const { updateLegFields, uploadFile } = await import("./frappe-api");
  const changes = await getPendingChanges();
  let synced = 0;
  for (const change of changes) {
    if (change.synced) continue;
    try {
      if (change.photoUri && change.photoType) {
        const fieldname = change.photoType === "pick" ? "pick_photo" : "drop_photo";
        await uploadFile(change.photoUri, "Transport Leg", change.legName, fieldname);
      }
      if (Object.keys(change.changes).length > 0) await updateLegFields(change.legName, change.changes);
      change.synced = true;
      synced++;
    } catch { /* retry next time */ }
  }
  await AsyncStorage.setItem(KEYS.pending, JSON.stringify(changes));
  await clearSyncedChanges();
  return synced;
}

export async function syncPendingStatusChanges(): Promise<number> {
  const { updateRunSheetStatus } = await import("./frappe-api");
  const changes = await getPendingStatusChanges();
  let synced = 0;
  for (const change of changes) {
    try {
      await updateRunSheetStatus(change.runSheetName, change.status);
      await removePendingStatusChange(change.runSheetName);
      synced++;
    } catch { /* retry */ }
  }
  return synced;
}

export async function getLastSyncTime(): Promise<string | null> {
  return AsyncStorage.getItem(KEYS.lastSync);
}

export async function setLastSyncTime(): Promise<void> {
  await AsyncStorage.setItem(KEYS.lastSync, new Date().toISOString());
}
