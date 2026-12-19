package floven.adapters

import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner

/** Own one binding per screen or Fragment view. Supply the app's tracking registration. */
class TrackingLifecycle(
    private val owner: LifecycleOwner,
    private val start: () -> (() -> Unit)
) : DefaultLifecycleObserver, AutoCloseable {
    private var stop: (() -> Unit)? = null
    private var closed = false

    var enabled: Boolean = true
        set(value) {
            field = value
            sync(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
        }

    init {
        owner.lifecycle.addObserver(this)
    }

    override fun onResume(owner: LifecycleOwner) = sync(true)

    override fun onPause(owner: LifecycleOwner) = sync(false)

    override fun onDestroy(owner: LifecycleOwner) = close()

    private fun sync(active: Boolean) {
        if (!closed && enabled && active) {
            if (stop == null) stop = start()
        } else {
            val cleanup = stop
            stop = null
            cleanup?.invoke()
        }
    }

    override fun close() {
        if (closed) return
        closed = true
        owner.lifecycle.removeObserver(this)
        sync(false)
    }
}
