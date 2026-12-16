/**
 * Device-wide registry of YubiKey serials enrolled in a Post-quantum Vault.
 * Mirrors vault/enrolledSerialRegistry.ts: a plain AsyncStorage set of bare
 * serials (no keys, no identity), best-effort, so it grants no authority.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'

const REGISTRY_KEY = 'vault_pqc_serial_registry_v1'

function isSerial(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(value)
}

async function readRegistry(): Promise<Set<string>> {
  try {
    const raw = await AsyncStorage.getItem(REGISTRY_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((s): s is string => isSerial(s)))
  } catch {
    return new Set()
  }
}

async function writeRegistry(serials: ReadonlySet<string>): Promise<void> {
  await AsyncStorage.setItem(REGISTRY_KEY, JSON.stringify([...serials]))
}

export const vaultPqcSerialRegistry = {
  /** Best-effort: a storage failure never fails the enrollment it records. */
  async record(serial: string): Promise<void> {
    if (!isSerial(serial)) return
    try {
      const current = await readRegistry()
      if (current.has(serial)) return
      current.add(serial)
      await writeRegistry(current)
    } catch (err) {
      console.warn('[vaultPqcSerialRegistry] record failed:', err)
    }
  },

  async forget(serial: string): Promise<void> {
    if (!isSerial(serial)) return
    try {
      const current = await readRegistry()
      if (!current.has(serial)) return
      current.delete(serial)
      await writeRegistry(current)
    } catch (err) {
      console.warn('[vaultPqcSerialRegistry] forget failed:', err)
    }
  },

  /** Never throws: an unreadable registry answers false. */
  async has(serial: string): Promise<boolean> {
    if (!isSerial(serial)) return false
    try {
      return (await readRegistry()).has(serial)
    } catch {
      return false
    }
  },

  /** Test/maintenance only. */
  async clearAll(): Promise<void> {
    await AsyncStorage.removeItem(REGISTRY_KEY)
  }
}
