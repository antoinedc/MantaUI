import SwiftUI

// ===========================================================================
// The mic and its ONE continuous gesture (tap: hands-free; hold: send on
// release; slide to cancel or lock), shared by the chat composer and Home's
// talk bar. The finished take is handed to `onTake`.
// ===========================================================================

struct VoiceMicButton: View {
    @ObservedObject var recorder: VoiceRecorder
    let available: Bool
    /// The finger's drag, fed to the held surface the caller draws.
    @Binding var translation: CGSize
    let tokens: Tokens
    let onStart: @MainActor () -> Void
    let onTake: @MainActor (String) -> Void

    @Environment(\.layoutDirection) private var layoutDirection
    /// When the current press began — nil while no finger is down. Sets the
    /// hold-vs-tap boundary at release (BET-1051).
    @State private var touchStart: Date?

    var body: some View {
        Button {
            // No-op on tap alone; recording is gesture-driven.
        } label: {
            ZStack {
                // The disc is drawn only while RECORDING. At rest the glyph
                // sits bare on the glass, like the attach control — a resting
                // dark disc read as a hole in the surface. While recording the
                // fill is the state indicator, so it stays.
                if recorder.isRecording {
                    Circle()
                        .fill(tokens.accentSolid)
                        .frame(width: Metrics.type.chatHeaderBtn, height: Metrics.type.chatHeaderBtn)
                }
                Image(systemName: recorder.isRecording ? "mic.fill" : "mic")
                    .font(.system(size: Metrics.type.body, weight: .semibold))
                    .foregroundColor(recorder.isRecording ? tokens.onAccent : tokens.tx2)
            }
            .frame(width: Metrics.type.chatHeaderBtn, height: Metrics.type.chatHeaderBtn)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .simultaneousGesture(
            DragGesture(minimumDistance: 0)
                .onChanged { value in
                    if touchStart == nil {
                        touchStart = Date()
                        onStart()
                    }
                    translation = value.translation
                    recorder.drag(dx: value.translation.width,
                                  dy: value.translation.height,
                                  isRTL: layoutDirection == .rightToLeft)
                }
                .onEnded { _ in
                    let heldMs = touchStart.map { Int(Date().timeIntervalSince($0) * 1000) } ?? 0
                    touchStart = nil
                    withAnimation(.smooth(duration: 0.22)) { translation = .zero }
                    release(heldMs: heldMs)
                }
        )
        .accessibilityLabel("Record")
        .accessibilityHint("Tap to record, then slide up to lock or left to cancel")
        .accessibilityIdentifier("mic-button")
        .disabled(!available)
        // A locked take no longer needs the finger, and an idle one has no gesture at
        // all: either way the press that started it is over, whether or not the drag's
        // `onEnded` was ever delivered to a view that had already been removed.
        .onChange(of: recorder.phase) { _, phase in
            if phase == .idle || recorder.isHandsFree {
                touchStart = nil
                translation = .zero
            }
        }
    }

    /// Map the end of the gesture to the machine input it produced. Decides
    /// nothing itself — it only picks the input.
    private func release(heldMs: Int) {
        switch recorder.phase {
        case .recordingHeld:
            if heldMs < Waveform.Constants.tapHoldMs {
                recorder.lockTake()                       // a tap → hands-free bar
            } else if let take = recorder.stop() {        // a hold → send
                onTake(take.id)
            }
        case .cancelling:
            recorder.stop()                               // the machine discards
        case .lockArmed:
            recorder.commitArmedLock()                // released at the top → hands-free
        default:
            break                                         // locked, or never armed
        }
    }
}
