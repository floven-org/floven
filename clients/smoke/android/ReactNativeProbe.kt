package floven.probe.hermesqueue

import android.app.Application
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint
import com.facebook.react.defaults.DefaultReactActivityDelegate
import com.facebook.react.defaults.DefaultReactHost
import com.facebook.react.shell.MainReactPackage
import com.facebook.react.soloader.OpenSourceMergedSoMapping
import com.facebook.soloader.SoLoader
import com.reactnativecommunity.asyncstorage.AsyncStoragePackage

class ProbeApplication : Application(), ReactApplication {
    override val reactHost: ReactHost by lazy {
        DefaultReactHost.getDefaultReactHost(
            context = applicationContext,
            packageList = listOf(MainReactPackage(), AsyncStoragePackage()),
            useDevSupport = false,
        )
    }

    override fun onCreate() {
        super.onCreate()
        SoLoader.init(this, OpenSourceMergedSoMapping)
        DefaultNewArchitectureEntryPoint.load()
    }
}

class ReactNativeProbe : ReactActivity() {
    override fun getMainComponentName() = "FlovenProbe"
    override fun createReactActivityDelegate(): ReactActivityDelegate =
        DefaultReactActivityDelegate(this, mainComponentName)
}
