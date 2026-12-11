import AsyncStorage from "@react-native-async-storage/async-storage";
import type { RunSheet, RunSheetBundle, TransportLeg, PendingChange, PendingStatusChange } from "./types";
import { fetchRunSheets, fetchRunSheetBundle, type FrappeConfig } from "./frappe-api";

const KEYS = {
  runSheets: "offline_run_sheets",
  pending: "offline_pending_changes",
  statusChanges: "pending_status_changes",
  lastSync: "last_sync_time",
  bundlePrefix: "offline_bundle",
  currentJob: "current_job_id",
};

export interface OfflineSession {
  profileId: string;
  api: FrappeConfig;
}

let _session: OfflineSession | null = null;

/**
 * Binds the offline store to one driver profile. Every key read or written
 * afterwards belongs to that profile only, and queued changes are sent with
 * that profile's own server config.
 */
export function setOfflineSession(session: OfflineSession | null): void {
  _session = session ? { profileId: session.profileId, api: { ...session.api } } : null;
}

export function getOfflineSession(): OfflineSession | null {
  return _session;
}

function requireSession(): OfflineSession {
  if (!_session) throw new Error("No active driver profile");
  return _session;
}

function scope(profileId: string): string {
  return encodeURIComponent(profileId);
}

function keyFor(profileId: string, base: string): string {
  return `${base}::${scope(profileId)}`;
}

function bundlePrefixFor(profileId: string): string {
  return `${KEYS.bundlePrefix}::${scope(profileId)}::`;
}

function bundleKey(profileId: string, name: string): string {
  return bundlePrefixFor(profileId) + name;
}

async function readJson<T>(key: string, fallback: T): Promise<T> {
  const raw = await AsyncStorage.getItem(key);
  return raw ? JSON.parse(raw) : fallback;
}

async function readRunSheets(profileId: string): Promise<RunSheet[]> {
  return readJson<RunSheet[]>(keyFor(profileId, KEYS.runSheets), []);
}

async function writeRunSheets(profileId: string, sheets: RunSheet[]): Promise<void> {
  await AsyncStorage.setItem(keyFor(profileId, KEYS.runSheets), JSON.stringify(sheets));
}

async function readBundle(profileId: string, name: string): Promise<RunSheetBundle | null> {
  return readJson<RunSheetBundle | null>(bundleKey(profileId, name), null);
}

async function writeBundle(profileId: string, name: string, bundle: RunSheetBundle): Promise<void> {
  await AsyncStorage.setItem(bundleKey(profileId, name), JSON.stringify(bundle));
}

async function readPending(profileId: string): Promise<PendingChange[]> {
  return readJson<PendingChange[]>(keyFor(profileId, KEYS.pending), []);
}

async function writePending(profileId: string, changes: PendingChange[]): Promise<void> {
  await AsyncStorage.setItem(keyFor(profileId, KEYS.pending), JSON.stringify(changes));
}

async function readStatusChanges(profileId: string): Promise<PendingStatusChange[]> {
  return readJson<PendingStatusChange[]>(keyFor(profileId, KEYS.statusChanges), []);
}

async function writeStatusChanges(profileId: string, changes: PendingStatusChange[]): Promise<void> {
  await AsyncStorage.setItem(keyFor(profileId, KEYS.statusChanges), JSON.stringify(changes));
}

export async function getCachedRunSheets(): Promise<RunSheet[]> {
  if (!_session) return [];
  return readRunSheets(_session.profileId);
}

export async function cacheRunSheets(sheets: RunSheet[]): Promise<void> {
  await writeRunSheets(requireSession().profileId, sheets);
}

export async function refreshRunSheets(driverId?: string): Promise<RunSheet[]> {
  const session = requireSession();
  const sheets = await fetchRunSheets(driverId, session.api);
  await writeRunSheets(session.profileId, sheets);
  return sheets;
}

export async function getCachedBundle(name: string): Promise<RunSheetBundle | null> {
  if (!_session) return null;
  return readBundle(_session.profileId, name);
}

export async function cacheBundle(name: string, bundle: RunSheetBundle): Promise<void> {
  await writeBundle(requireSession().profileId, name, bundle);
}

export async function refreshBundle(name: string): Promise<RunSheetBundle> {
  const session = requireSession();
  const bundle = await fetchRunSheetBundle(name, session.api);
  await writeBundle(session.profileId, name, bundle);
  return bundle;
}

/** Looks up a leg in the active profile's cached bundles only. */
export async function findCachedLeg(legName: string): Promise<{ bundle: RunSheetBundle; leg: TransportLeg } | null> {
  if (!_session) return null;
  const prefix = bundlePrefixFor(_session.profileId);
  const keys = await AsyncStorage.getAllKeys();
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    const raw = await AsyncStorage.getItem(key);
    if (!raw) continue;
    const bundle: RunSheetBundle = JSON.parse(raw);
    const leg = bundle.legs.find((l) => l.name === legName);
    if (leg) return { bundle, leg };
  }
  return null;
}

export async function getPendingChanges(): Promise<PendingChange[]> {
  if (!_session) return [];
  return readPending(_session.profileId);
}

export async function addPendingChange(change: PendingChange): Promise<void> {
  const { profileId } = requireSession();
  const existing = await readPending(profileId);
  existing.push(change);
  await writePending(profileId, existing);
}

export async function removePendingChange(id: string): Promise<void> {
  const { profileId } = requireSession();
  const existing = await readPending(profileId);
  await writePending(profileId, existing.filter((c) => c.id !== id));
}

export async function clearSyncedChanges(): Promise<void> {
  const { profileId } = requireSession();
  const existing = await readPending(profileId);
  await writePending(profileId, existing.filter((c) => !c.synced));
}

export async function applyLocalChange(runSheetName: string, legName: string, changes: Partial<TransportLeg>): Promise<void> {
  const { profileId } = requireSession();
  const bundle = await readBundle(profileId, runSheetName);
  if (!bundle) return;
  const legIdx = bundle.legs.findIndex((l) => l.name === legName);
  if (legIdx >= 0) {
    bundle.legs[legIdx] = { ...bundle.legs[legIdx], ...changes };
    await writeBundle(profileId, runSheetName, bundle);
  }
}

export async function getPendingStatusChanges(): Promise<PendingStatusChange[]> {
  if (!_session) return [];
  return readStatusChanges(_session.profileId);
}

export async function addPendingStatusChange(change: PendingStatusChange): Promise<void> {
  const { profileId } = requireSession();
  const existing = await readStatusChanges(profileId);
  const idx = existing.findIndex((c) => c.runSheetName === change.runSheetName);
  if (idx >= 0) existing[idx] = change;
  else existing.push(change);
  await writeStatusChanges(profileId, existing);
}

export async function removePendingStatusChange(runSheetName: string): Promise<void> {
  const { profileId } = requireSession();
  const existing = await readStatusChanges(profileId);
  await writeStatusChanges(profileId, existing.filter((c) => c.runSheetName !== runSheetName));
}

export async function applyLocalStatusChange(runSheetName: string, newStatus: string): Promise<void> {
  const { profileId } = requireSession();
  const sheets = await readRunSheets(profileId);
  const sheetIdx = sheets.findIndex((s) => s.name === runSheetName);
  if (sheetIdx >= 0) { sheets[sheetIdx].status = newStatus; await writeRunSheets(profileId, sheets); }
  const bundle = await readBundle(profileId, runSheetName);
  if (bundle) { bundle.doc.status = newStatus; await writeBundle(profileId, runSheetName, bundle); }
}

export async function syncPendingChanges(): Promise<number> {
  const { updateLegFields, uploadFile } = await import("./frappe-api");
  if (!_session) return 0;
  const { profileId, api } = _session;
  const changes = await readPending(profileId);
  const syncedIds = new Set<string>();
  for (const change of changes) {
    if (change.synced) continue;
    try {
      if (change.photoUri && change.photoType) {
        const fieldname = change.photoType === "pick" ? "pick_photo" : "drop_photo";
        await uploadFile(change.photoUri, "Transport Leg", change.legName, fieldname, api);
      }
      if (Object.keys(change.changes).length > 0) await updateLegFields(change.legName, change.changes, api);
      syncedIds.add(change.id);
    } catch { /* retry next time */ }
  }
  const latest = await readPending(profileId);
  await writePending(profileId, latest.filter((c) => !c.synced && !syncedIds.has(c.id)));
  return syncedIds.size;
}

export async function syncPendingStatusChanges(): Promise<number> {
  const { updateRunSheetStatus } = await import("./frappe-api");
  if (!_session) return 0;
  const { profileId, api } = _session;
  const changes = await readStatusChanges(profileId);
  let synced = 0;
  for (const change of changes) {
    try {
      await updateRunSheetStatus(change.runSheetName, change.status, api);
      const latest = await readStatusChanges(profileId);
      await writeStatusChanges(profileId, latest.filter((c) => !(c.runSheetName === change.runSheetName && c.timestamp === change.timestamp)));
      synced++;
    } catch { /* retry */ }
  }
  return synced;
}

export async function getLastSyncTime(): Promise<string | null> {
  if (!_session) return null;
  return AsyncStorage.getItem(keyFor(_session.profileId, KEYS.lastSync));
}

export async function setLastSyncTime(): Promise<void> {
  await AsyncStorage.setItem(keyFor(requireSession().profileId, KEYS.lastSync), new Date().toISOString());
}

export async function getStoredCurrentJob(profileId: string): Promise<string | null> {
  return AsyncStorage.getItem(keyFor(profileId, KEYS.currentJob));
}

export async function setStoredCurrentJob(profileId: string, id: string | null): Promise<void> {
  const key = keyFor(profileId, KEYS.currentJob);
  if (id) await AsyncStorage.setItem(key, id);
  else await AsyncStorage.removeItem(key);
}
