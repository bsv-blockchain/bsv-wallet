package com.margelo.nitro.yubikeypiv

import android.app.Activity
import android.app.Application
import android.app.PendingIntent
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.content.IntentFilter
import android.database.Cursor
import android.net.Uri
import android.nfc.NfcAdapter
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper

/**
 * Keeps a YubiKey's NFC link out of the browser while this app is on screen.
 *
 * A YubiKey answers an NFC tap with an NDEF record: a my.yubico.com URL from
 * its OTP application. When no app claims the tag, Android opens that URL in
 * the browser. The PIV ceremonies claim the tag with YubiKit's reader mode,
 * but only while discovery runs. A key held to the phone between ceremonies,
 * or still on it when a ceremony ends, went to the browser and covered the
 * screen where the person was about to sign or set up a key.
 *
 * While an Activity of this app is resumed, foreground dispatch sends every
 * tag to that Activity instead. The filter is ACTION_TAG_DISCOVERED only, so
 * Android sends the plain tag intent, which carries no URI. React Native's
 * onNewIntent forwards a URI to Linking only for VIEW and NDEF_DISCOVERED
 * intents, so the tag goes nowhere. YubiKit's reader mode, when on, wins over
 * foreground dispatch, so the ceremonies are unchanged.
 *
 * Foreground dispatch does not turn off card emulation, so tap-to-pay keeps
 * working while the app is open. It cannot help when the app is in the
 * background: then the tap is not this app's to claim.
 */
object NfcLinkGuard {
  private val main = Handler(Looper.getMainLooper())
  private var resumed: Activity? = null

  fun install(application: Application) {
    application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
      override fun onActivityResumed(activity: Activity) {
        resumed = activity
        // posted, so it runs after the resume is complete: Android refuses
        // foreground dispatch for an Activity that is not resumed yet
        main.post { if (resumed === activity) arm(activity) }
      }

      override fun onActivityPaused(activity: Activity) {
        if (resumed === activity) resumed = null
        disarm(activity)
      }

      override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
      override fun onActivityStarted(activity: Activity) {}
      override fun onActivityStopped(activity: Activity) {}
      override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
      override fun onActivityDestroyed(activity: Activity) {}
    })
  }

  /** Claim tags again for the resumed Activity. Called after a ceremony's
   *  reader mode ends, in case that also ended the claim. */
  fun rearm() {
    main.post { resumed?.let { arm(it) } }
  }

  private fun arm(activity: Activity) {
    try {
      val adapter = NfcAdapter.getDefaultAdapter(activity) ?: return
      val intent = Intent(activity, activity.javaClass).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
      // Android fills the tag into the intent, so it must stay mutable
      val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
      val pending = PendingIntent.getActivity(activity, 0, intent, flags)
      val filters = arrayOf(IntentFilter(NfcAdapter.ACTION_TAG_DISCOVERED))
      adapter.enableForegroundDispatch(activity, pending, filters, null)
    } catch (_: Throwable) {
      // NFC off, no radio, or the Activity is no longer resumed: nothing to guard
    }
  }

  private fun disarm(activity: Activity) {
    try {
      NfcAdapter.getDefaultAdapter(activity)?.disableForegroundDispatch(activity)
    } catch (_: Throwable) {}
  }
}

/**
 * Installs NfcLinkGuard when the app process starts, before any Activity is
 * created. Android creates every ContentProvider in the manifest at start-up,
 * so the guard needs no call from the app or from JS.
 */
class NfcLinkGuardInstaller : ContentProvider() {
  override fun onCreate(): Boolean {
    (context?.applicationContext as? Application)?.let { NfcLinkGuard.install(it) }
    return true
  }

  override fun query(
    uri: Uri,
    projection: Array<out String>?,
    selection: String?,
    selectionArgs: Array<out String>?,
    sortOrder: String?
  ): Cursor? = null

  override fun getType(uri: Uri): String? = null
  override fun insert(uri: Uri, values: ContentValues?): Uri? = null
  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0
}
