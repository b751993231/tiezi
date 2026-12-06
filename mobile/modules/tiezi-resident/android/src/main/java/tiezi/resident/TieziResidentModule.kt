package tiezii.resident

import android.app.ActivityManager
import android.content.Context
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class TieziResidentModule : Module() {
    override fun definition() = ModuleDefinition {
        Name("TieziResident")

        AsyncFunction("startResidentService") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            TieziResidentService.start(context)
            true
        }

        AsyncFunction("stopResidentService") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            TieziResidentService.stop(context)
            true
        }

        AsyncFunction("getLaunchAction") {
            val activity = appContext.currentActivity ?: return@AsyncFunction null
            activity.intent?.getStringExtra(TieziTileService.EXTRA_ACTION)
        }

        AsyncFunction("isResidentServiceRunning") {
            val context = appContext.reactContext ?: return@AsyncFunction false
            val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            @Suppress("DEPRECATION")
            manager.getRunningServices(Int.MAX_VALUE).any {
                it.service.className == TieziResidentService::class.java.name
            }
        }
    }
}
