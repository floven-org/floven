import SwiftUI

private struct TrackingViewModifier: ViewModifier {
    @Environment(\.scenePhase) private var scenePhase
    @State private var appeared = false
    @State private var stop: (() -> Void)?
    let enabled: Bool
    let start: () -> () -> Void

    func body(content: Content) -> some View {
        content
            .onAppear {
                appeared = true
                sync()
            }
            .onDisappear {
                appeared = false
                sync()
            }
            .onChange(of: scenePhase) { _ in sync() }
            .onChange(of: enabled) { _ in sync() }
    }

    private func sync() {
        if enabled && appeared && scenePhase == .active {
            if stop == nil { stop = start() }
        } else {
            let cleanup = stop
            stop = nil
            cleanup?()
        }
    }
}

public extension View {
    /// Register while this view is mounted and its scene is active.
    func flovenTracking(enabled: Bool = true, start: @escaping () -> () -> Void) -> some View {
        modifier(TrackingViewModifier(enabled: enabled, start: start))
    }
}
