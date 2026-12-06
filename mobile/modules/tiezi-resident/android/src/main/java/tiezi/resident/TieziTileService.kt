package tiezii.resident

import android.content.Intent
import android.service.quicksettings.TileService

/**
 * Quick-settings tile: "send current clipboard". Android only lets a
 * foreground app read the clipboard, so the tile brings the app forward
 * with an intent extra; the JS side sees the extra on open and pushes the
 * clipboard through the relay.
 */
class TieziTileService : TileService() {
    override fun onClick() {
        super.onClick()
        val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra(EXTRA_ACTION, ACTION_SEND_CLIPBOARD)
        }
        if (launch != null) {
            startActivityAndCollapse(launch)
        }
    }

    companion object {
        const val EXTRA_ACTION = "tiezi_action"
        const val ACTION_SEND_CLIPBOARD = "send_clipboard"
    }
}
