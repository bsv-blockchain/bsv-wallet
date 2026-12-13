package com.margelo.nitro.yubikeypiv

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Device-only copy of a Vault card's PIV management key, keyed by YubiKey serial.
 *
 * The first enrollment still replaces the factory management key with CSPRNG
 * bytes that never cross the JS bridge. Those bytes used to be discarded, which
 * made a second retired slot impossible to generate. They are now wrapped by an
 * Android Keystore AES key and kept in app-private prefs so a later enrollment
 * on THIS device can authenticate and write an empty retired slot.
 *
 * A phone that does not hold this secret cannot admin the card. Signing never
 * needs it. Reset deletes it. The bytes are never logged.
 */
internal object VaultManagementKeyStore {
  private const val PREFS = "vault.piv.management"
  private const val WRAP_ALIAS = "vault.piv.management.wrap"
  private const val ANDROID_KEYSTORE = "AndroidKeyStore"
  private const val GCM_TAG_BITS = 128

  fun load(context: Context, serial: String): ByteArray? {
    val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(prefKey(serial), null)
      ?: return null
    return try {
      val packed = Base64.decode(raw, Base64.NO_WRAP)
      if (packed.size <= 12) return null
      val iv = packed.copyOfRange(0, 12)
      val body = packed.copyOfRange(12, packed.size)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, wrapKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
      cipher.doFinal(body)
    } catch (_: Throwable) {
      null
    }
  }

  fun save(context: Context, serial: String, key: ByteArray) {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, wrapKey())
    val iv = cipher.iv
    val body = cipher.doFinal(key)
    val packed = ByteArray(iv.size + body.size)
    System.arraycopy(iv, 0, packed, 0, iv.size)
    System.arraycopy(body, 0, packed, iv.size, body.size)
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
      .putString(prefKey(serial), Base64.encodeToString(packed, Base64.NO_WRAP))
      .apply()
  }

  fun delete(context: Context, serial: String) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(prefKey(serial)).apply()
  }

  private fun prefKey(serial: String): String = "k.$serial"

  private fun wrapKey(): SecretKey {
    val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    val existing = keyStore.getKey(WRAP_ALIAS, null) as? SecretKey
    if (existing != null) return existing
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
    generator.init(
      KeyGenParameterSpec.Builder(
        WRAP_ALIAS,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return generator.generateKey()
  }
}
