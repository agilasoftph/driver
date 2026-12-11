/**
 * Node stand-in for the Web Storage surface that
 * @react-native-async-storage/async-storage@2.2.0 uses in its default entry
 * (lib/commonjs/AsyncStorage.js). Keys are stored and returned exactly, with
 * no profile prefix. The native Android and iOS backends do the same: one
 * app database / manifest, lookup by the key string the caller passes.
 */
class MemoryStorage {
  #map = new Map<string, string>();

  get length(): number {
    return this.#map.size;
  }

  key(index: number): string | null {
    return Array.from(this.#map.keys())[index] ?? null;
  }

  getItem(key: string): string | null {
    const value = this.#map.get(String(key));
    return value === undefined ? null : value;
  }

  setItem(key: string, value: string): void {
    this.#map.set(String(key), String(value));
  }

  removeItem(key: string): void {
    this.#map.delete(String(key));
  }

  clear(): void {
    this.#map.clear();
  }
}

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const storage = new MemoryStorage();
const windowRecord = globalThis as typeof globalThis & {
  window?: typeof globalThis;
  localStorage?: MemoryStorage;
};
windowRecord.window = globalThis;
windowRecord.localStorage = storage;
windowRecord.window.localStorage = storage;
