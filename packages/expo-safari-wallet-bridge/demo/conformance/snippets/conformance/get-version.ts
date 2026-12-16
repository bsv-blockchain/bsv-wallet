// @ts-nocheck
import { conformanceWallet } from './support'

export async function conformanceGetVersion(runner) {
  const wallet = conformanceWallet()
  const version = await wallet.getVersion({})
  const versionText = version.version
  // BRC-100: vendor-major.minor.patch, 7-30 bytes. BRC-263 lets a wallet append
  // capability flags after a "~" (for example "bsvwt-1.0.0~J"), still within 30 bytes.
  const versionOk = versionText.length >= 7
    && versionText.length <= 30
    && /^[^\s]+-\d+\.\d+\.\d+(?:~[A-Za-z0-9_-]+)?$/.test(versionText)
  if (!versionOk) {
    throw new Error(`Version "${versionText}" is not vendor-major.minor.patch[~flags] within 7-30 bytes`)
  }
  runner.log({ version: versionText })
}
