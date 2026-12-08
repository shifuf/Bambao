# Upstream sync and Android isolation

The app follows upstream 0.43.2 while retaining Android storage, on-phone APK builds, phone tools and the live conversation screen. GUI launches require the independent display, including system applications. Shell commands that bypass screen routing are refused by the tool hook and phone shell. The native display must provide independent input focus and must not steal the top focus. Unsupported devices return a clear error.

The ongoing notification uses the current conversation title with localized state and actions. Its bridge receives updates from the open conversation, including renames. Update lookup, APK downloads and desktop manifest endpoints use shifuf/Bambao releases exclusively.

- [x] Save current Android work and merge upstream main, preserving runtime-specific skills and upstream skill imports.
- [x] Add regression coverage for shell bypasses, notification updates and update release URL ownership.
- [x] Enforce display focus and launch isolation, and connect the notification title.
- [x] Restrict update sources and keep version metadata equal to upstream.
- [x] Verify affected tests, type checks, native checks and an updated signed APK on the connected Android emulator.

Validation passed for 477 related tests, affected TypeScript projects and the Kotlin IPC checks. The Android 15 emulator verified the current conversation notification, independent display focus, Settings launch, live preview, manual swipe, handback to the model and automatic display release after the run. The emulator runs the display worker through ADB because its su implementation grants access to the shell. A physical Root authorization remains device-dependent. Strict independent focus requires Android 14 or newer.
