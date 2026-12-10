import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import * as LocalAuth from "expo-local-authentication";
import type { DriverProfile, StoredDriverProfile } from "./types";
import { generatePinSalt, hashPin } from "./pin-hash";

const PROFILES_KEY = "driver_profiles";
const CREDENTIALS_KEY_PREFIX = "driver_profile_credentials_";
const AVATAR_COLORS = ["#3478C6", "#F27A2E", "#34C759", "#FF3B30", "#AF52DE", "#FF9500", "#5856D6", "#FF2D55"];

interface ProfileCredentials {
  apiKey: string;
  apiSecret: string;
}

type LegacyStoredProfile = StoredDriverProfile & Partial<ProfileCredentials> & { pin?: string };

export type NewProfileInput = Omit<DriverProfile, "id" | "avatarColor" | "createdAt" | "pinHash" | "pinSalt"> & {
  pin?: string;
};

// The web build has no secure store (expo-secure-store ships an empty web module) and AsyncStorage
// there is browser localStorage, so web credentials live only in memory for the current page session.
const webCredentials = new Map<string, ProfileCredentials>();

function credentialsKey(profileId: string): string {
  return CREDENTIALS_KEY_PREFIX + profileId.replace(/[^\w.-]/g, "_");
}

async function readCredentials(profileId: string): Promise<ProfileCredentials | null> {
  if (Platform.OS === "web") return webCredentials.get(profileId) ?? null;
  try {
    const raw = await SecureStore.getItemAsync(credentialsKey(profileId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.apiKey !== "string" || typeof parsed?.apiSecret !== "string") return null;
    return { apiKey: parsed.apiKey, apiSecret: parsed.apiSecret };
  } catch {
    return null;
  }
}

async function writeCredentials(profileId: string, credentials: ProfileCredentials): Promise<void> {
  if (Platform.OS === "web") {
    webCredentials.set(profileId, credentials);
    return;
  }
  await SecureStore.setItemAsync(credentialsKey(profileId), JSON.stringify(credentials), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}

async function deleteCredentials(profileId: string): Promise<void> {
  webCredentials.delete(profileId);
  if (Platform.OS === "web") return;
  try {
    await SecureStore.deleteItemAsync(credentialsKey(profileId));
  } catch {
    // Nothing to delete.
  }
}

function toStored(profile: StoredDriverProfile): StoredDriverProfile {
  const stored: StoredDriverProfile = {
    id: profile.id,
    siteUrl: profile.siteUrl,
    userName: profile.userName,
    fullName: profile.fullName,
    driverName: profile.driverName,
    driverId: profile.driverId,
    avatarColor: profile.avatarColor,
    createdAt: profile.createdAt,
  };
  if (profile.pinHash && profile.pinSalt) {
    stored.pinHash = profile.pinHash;
    stored.pinSalt = profile.pinSalt;
  }
  if (profile.useBiometric !== undefined) stored.useBiometric = profile.useBiometric;
  return stored;
}

async function readStoredProfiles(): Promise<StoredDriverProfile[]> {
  let entries: LegacyStoredProfile[];
  try {
    const raw = await AsyncStorage.getItem(PROFILES_KEY);
    entries = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(entries)) return [];
  } catch {
    return [];
  }

  // Older builds kept the API key, API secret and PIN in this blob; move them out and rewrite it.
  let migrated = false;
  const stored = await Promise.all(
    entries.map(async (entry) => {
      if (entry.apiKey === undefined && entry.apiSecret === undefined && entry.pin === undefined) {
        return toStored(entry);
      }
      migrated = true;
      if (entry.apiKey || entry.apiSecret) {
        const credentials = { apiKey: entry.apiKey ?? "", apiSecret: entry.apiSecret ?? "" };
        try {
          await writeCredentials(entry.id, credentials);
        } catch {
          webCredentials.set(entry.id, credentials);
        }
      }
      const next = toStored(entry);
      if (entry.pin) {
        next.pinSalt = generatePinSalt();
        next.pinHash = hashPin(entry.pin, next.pinSalt);
      }
      return next;
    }),
  );
  if (migrated) {
    await AsyncStorage.setItem(PROFILES_KEY, JSON.stringify(stored));
  }
  return stored;
}

export async function getProfiles(): Promise<DriverProfile[]> {
  const stored = await readStoredProfiles();
  return Promise.all(
    stored.map(async (profile) => {
      const credentials = (await readCredentials(profile.id)) ?? webCredentials.get(profile.id);
      return { ...profile, apiKey: credentials?.apiKey ?? "", apiSecret: credentials?.apiSecret ?? "" };
    }),
  );
}

export function hasCredentials(profile: DriverProfile): boolean {
  return Boolean(profile.apiKey && profile.apiSecret);
}

export async function saveProfiles(profiles: DriverProfile[]): Promise<void> {
  const previous = await readStoredProfiles();
  for (const profile of profiles) {
    if (hasCredentials(profile)) {
      await writeCredentials(profile.id, { apiKey: profile.apiKey, apiSecret: profile.apiSecret });
    }
  }
  const keep = new Set(profiles.map((p) => p.id));
  for (const old of previous) {
    if (!keep.has(old.id)) await deleteCredentials(old.id);
  }
  await AsyncStorage.setItem(PROFILES_KEY, JSON.stringify(profiles.map(toStored)));
}

export async function addProfile(profile: NewProfileInput): Promise<DriverProfile> {
  const { pin, ...fields } = profile;
  const profiles = await getProfiles();
  const existing = profiles.find((p) => p.siteUrl === fields.siteUrl && p.userName === fields.userName);
  let saved: DriverProfile;
  if (existing) {
    saved = { ...existing, ...fields };
    profiles[profiles.indexOf(existing)] = saved;
  } else {
    saved = {
      ...fields,
      id: `profile_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      avatarColor: AVATAR_COLORS[profiles.length % AVATAR_COLORS.length],
      createdAt: new Date().toISOString(),
    };
    profiles.push(saved);
  }
  if (pin) {
    saved.pinSalt = generatePinSalt();
    saved.pinHash = hashPin(pin, saved.pinSalt);
  }
  await saveProfiles(profiles);
  return saved;
}

export async function updateProfile(id: string, updates: Partial<DriverProfile>): Promise<void> {
  const profiles = await getProfiles();
  const idx = profiles.findIndex((p) => p.id === id);
  if (idx >= 0) {
    profiles[idx] = { ...profiles[idx], ...updates };
    await saveProfiles(profiles);
  }
}

export async function setProfilePin(id: string, pin: string): Promise<DriverProfile | null> {
  const profiles = await getProfiles();
  const idx = profiles.findIndex((p) => p.id === id);
  if (idx < 0) return null;
  const next: DriverProfile = { ...profiles[idx], pinHash: undefined, pinSalt: undefined };
  if (pin) {
    next.pinSalt = generatePinSalt();
    next.pinHash = hashPin(pin, next.pinSalt);
  }
  profiles[idx] = next;
  await saveProfiles(profiles);
  return next;
}

export async function removeProfile(id: string): Promise<void> {
  const profiles = await getProfiles();
  await saveProfiles(profiles.filter((p) => p.id !== id));
  await deleteCredentials(id);
}

export async function checkBiometricAvailability(): Promise<boolean> {
  if (Platform.OS === "web") return false;
  try {
    const hasHardware = await LocalAuth.hasHardwareAsync();
    const isEnrolled = await LocalAuth.isEnrolledAsync();
    return hasHardware && isEnrolled;
  } catch { return false; }
}

export async function authenticateWithBiometric(): Promise<boolean> {
  if (Platform.OS === "web") return false;
  try {
    const result = await LocalAuth.authenticateAsync({ promptMessage: "Unlock Driver Profile", cancelLabel: "Use PIN" });
    return result.success;
  } catch { return false; }
}
