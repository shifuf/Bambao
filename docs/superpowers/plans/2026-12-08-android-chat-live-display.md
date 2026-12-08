# Android Chat Live Display Implementation Plan

**Goal**

When the model uses the phone screen, the conversation shows a live thumbnail at the right of its title bar. Open it to watch the virtual display, take control, or hand it back to the model.
Release the display when that run settles. Remove the standalone display controls from Phone debugging.

**Design**

Follow Agent-VScreen's independent frame preview and control handoff, Eta's thumbnail that expands in place, and Mika's touch mapping and explicit control state. Reuse the Android display worker, authenticated device IPC, and Bambao's binary plugin streams. The native worker samples its existing surface and provides scaled JPEG frames on demand. The model still receives full-size PNG observations. New frames go only to viewers of the owning conversation and are dropped on slow connections.

- [x] Extend `android-device.test.ts` to cover successive live frames during an app launch, conversation isolation, and model input during and after takeover. Verify the new tests fail.
- [x] Add preview capture to `DisplayWorker.kt` and forward it through `DeviceHost.kt` without blocking on action commands. Bind control requests to the active secondary display ID.
- [x] Register the conversation preview stream and control RPCs in the computer-use plugin. Serialize actions and invalidate the model's previous observation after manual control.
- [x] Wire the host's runtime-neutral `agent_settled` event to display cleanup. Test automatic closure even while the user is controlling the screen.
- [x] Mount the thumbnail and expandable, interactive preview in the Android chat title bar. Support tapping, swiping, Android Back, text entry, and explicit handback. Free frame resources when leaving the chat.
- [x] Run regression tests and type checks, then build and sign an ARM64 APK. Exercise the preview, takeover, handback, and the separation from the main screen on the connected emulator.

The Android 15 emulator ran the packaged display worker under ADB shell. The test opened Settings from a chat, swiped in the preview after taking control, handed it back for an AI swipe, and checked that Android released the display once the run settled. The installed Phone debugging page exposes conversation and APK export settings. A physical Root grant still needs device verification.
