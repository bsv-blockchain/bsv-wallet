import type { YubiKeyPiv } from './specs/YubiKeyPiv.nitro'

export type { YubiKeyPiv }

export interface OtpSlotInfo {
  configured: boolean
  touch: boolean
}

export interface OtpSlotState {
  slot1: OtpSlotInfo
  slot2: OtpSlotInfo
}
