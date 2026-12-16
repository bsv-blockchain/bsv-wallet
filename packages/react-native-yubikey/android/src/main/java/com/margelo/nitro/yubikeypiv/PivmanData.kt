package com.margelo.nitro.yubikeypiv

import java.io.ByteArrayOutputStream

/**
 * Pure TLV helpers for the two PIV data objects ykman (yubikit pivman.py) uses
 * to keep a management key on the card behind the PIN. No card or Android types
 * so they unit-test on the plain JVM.
 *
 * - PIVMAN_DATA 0x5FFF00: `80 { 81 <flags>, ... }`. Flag 0x02 means the
 *   management key is stored PIN-protected.
 * - PIVMAN_PROTECTED_DATA 0x5FC109 (the PIV "printed information" object, only
 *   readable after PIN VERIFY): `88 { 89 <key bytes> }`.
 *
 * `PivSession.getObject/putObject` already strip/add the outer 0x53 wrapper, so
 * these helpers work on the bare contents.
 */
internal object PivmanData {
  const val OBJECT_PIVMAN_DATA = 0x5FFF00
  const val OBJECT_PIVMAN_PROTECTED_DATA = 0x5FC109

  private const val TAG_DATA = 0x80
  private const val TAG_FLAGS = 0x81
  private const val TAG_SALT = 0x82
  private const val TAG_PROTECTED = 0x88
  private const val TAG_KEY = 0x89
  private const val FLAG_MGM_KEY_PROTECTED = 0x02

  class Tlv(val tag: Int, val value: ByteArray)

  /** Parse a sequence of single-byte-tag TLVs that fills `data` exactly, or null. */
  fun parse(data: ByteArray?): List<Tlv>? {
    if (data == null) return null
    val out = mutableListOf<Tlv>()
    var i = 0
    while (i < data.size) {
      val tag = data[i++].toInt() and 0xff
      if (i >= data.size) return null
      var len = data[i++].toInt() and 0xff
      if (len >= 0x80) {
        val n = len and 0x7f
        if (n < 1 || n > 2 || i + n > data.size) return null
        len = 0
        repeat(n) { len = (len shl 8) or (data[i++].toInt() and 0xff) }
      }
      if (len < 0 || i + len > data.size) return null
      out.add(Tlv(tag, data.copyOfRange(i, i + len)))
      i += len
    }
    return out
  }

  fun encode(tlvs: List<Tlv>): ByteArray {
    val out = ByteArrayOutputStream()
    for (t in tlvs) {
      out.write(t.tag)
      val n = t.value.size
      when {
        n < 0x80 -> out.write(n)
        n <= 0xff -> { out.write(0x81); out.write(n) }
        else -> { out.write(0x82); out.write(n shr 8); out.write(n and 0xff) }
      }
      out.write(t.value)
    }
    return out.toByteArray()
  }

  /** True when pivman data parses as `80 { 81 flags }` with the 0x02 bit set. */
  fun isManagementKeyProtected(pivmanData: ByteArray?): Boolean {
    val inner = innerOf(pivmanData, TAG_DATA) ?: return false
    val flags = inner.firstOrNull { it.tag == TAG_FLAGS }?.value ?: return false
    return flags.isNotEmpty() && (flags[0].toInt() and FLAG_MGM_KEY_PROTECTED) != 0
  }

  /** The stored key from protected data `88 { 89 key }`, or null when absent or malformed. */
  fun extractStoredKey(protectedData: ByteArray?): ByteArray? {
    val inner = innerOf(protectedData, TAG_PROTECTED) ?: return null
    val key = inner.firstOrNull { it.tag == TAG_KEY }?.value ?: return null
    return if (key.isEmpty()) null else key.copyOf()
  }

  /** `88 { 89 key }`. */
  fun encodeProtectedData(key: ByteArray): ByteArray =
    encode(listOf(Tlv(TAG_PROTECTED, encode(listOf(Tlv(TAG_KEY, key))))))

  /**
   * New pivman data with the PIN-protected flag set. A parsable `80` object keeps
   * its other tags and gets 0x02 OR-ed into tag 0x81 (added when missing). A PIN-
   * derived salt (0x82) is dropped: ykman prefers a derived key over a stored
   * one when a salt is present. Anything else is replaced by `80 03 81 01 02`.
   */
  fun withManagementKeyProtected(existing: ByteArray?): ByteArray {
    val inner = innerOf(existing, TAG_DATA)
      ?: return byteArrayOf(0x80.toByte(), 0x03, 0x81.toByte(), 0x01, 0x02)
    val rebuilt = mutableListOf<Tlv>()
    var flagged = false
    for (t in inner) {
      when {
        t.tag == TAG_SALT -> Unit
        t.tag == TAG_FLAGS && !flagged -> {
          val first = if (t.value.isEmpty()) 0 else t.value[0].toInt() and 0xff
          val v = t.value.copyOf(maxOf(1, t.value.size))
          v[0] = (first or FLAG_MGM_KEY_PROTECTED).toByte()
          rebuilt.add(Tlv(TAG_FLAGS, v))
          flagged = true
        }
        else -> rebuilt.add(t)
      }
    }
    if (!flagged) rebuilt.add(0, Tlv(TAG_FLAGS, byteArrayOf(FLAG_MGM_KEY_PROTECTED.toByte())))
    return encode(listOf(Tlv(TAG_DATA, encode(rebuilt))))
  }

  /** Contents of the single outer TLV `outerTag`, or null if `data` is anything else. */
  private fun innerOf(data: ByteArray?, outerTag: Int): List<Tlv>? {
    val outer = parse(data) ?: return null
    if (outer.size != 1 || outer[0].tag != outerTag) return null
    return parse(outer[0].value)
  }
}
