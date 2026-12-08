# Android Device and APK Build Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the Bambao APK with native folder selection, immersive bars, Root/ADB device tools, a virtual display, and conversational on-device APK builds with automatic toolchain preparation and shared-storage export.

**Architecture:** Keep the existing Tauri Android shell and embedded Node server. Native Android code handles storage and privileged display operations, while the existing computer-use plugin exposes authenticated device operations and a new APK build module to conversations.

**Tech Stack:** Kotlin, Android SDK, Tauri/Rust, Node/TypeScript, React, PRoot/Ubuntu ARM64, Gradle.

**Spec:** docs/superpowers/specs/2026-12-07-android-device-tools-design.md

## Global Constraints

- Final artifact is a signed arm64 APK including the local Node backend.
- Android generated files must have their source in tracked scripts/templates.
- Virtual screen operations must address their actual Display ID.
- APK builds must detect missing tools and use executable ARM64 resources.
- Successful APKs go to a shared system directory, default `/storage/emulated/0/Download/Bambao`.

## Review Focus

- Canceled folder dialogs resolve without hanging or choosing a stale path.
- Remote pages cannot obtain native Root access.
- Canceled commands and builds release subprocesses and preserve valid caches.
- ARM64 builds avoid the desktop x86_64 aapt2 binary.
- Virtual display failures never redirect input to the main display.

### Task 1 — System storage and insets

**Files:** apps/desktop/scripts/android-runtime.ts, apps/desktop/scripts/android/, apps/web/src/lib/native.ts, apps/web/src/lib/viewport.ts, apps/web/src/components/FolderPicker.tsx, apps/web/src/styles.css.

**Interfaces:** asynchronous `pickFolder` bridge returns `{path,error}` or cancellation, native inset notifications expose all safe edges.

- [ ] Trace the existing Android generation and native bridge.
- [ ] Implement ACTION_OPEN_DOCUMENT_TREE, validated filesystem path conversion, grants and storage settings.
- [ ] Route only local Android folder picks through the native bridge.
- [ ] Apply correct immersive insets and verify generated Kotlin plus web build.

### Task 2 — Device operations and virtual display

**Files:** new tracked Kotlin device/display helpers under apps/desktop/scripts/android/, native generator wiring, plugins/computer-use/src/android/, apps/web/src/components/AndroidDeviceSettings.tsx.

**Interfaces:** native loopback service uses an app-private token and exports status, shell, apps, export, virtual display create/frame/launch/input/stop. Node plugin uses environment-provided endpoint/token. Root and ADB requests share result shapes.

- [ ] Implement permission status, bounded subprocess execution, app inventory/export and Root service boot.
- [ ] Implement independent Display/ImageReader lifecycle and display-specific launch/input.
- [ ] Register conversational device tools and a settings UI using existing plugin RPC.
- [ ] Verify timeout/error/authentication/display isolation with targeted tests and Android compilation.

### Task 3 — Conversational APK build

**Files:** plugins/computer-use/src/android-build.ts, plugins/computer-use/test/android-build.test.ts, plugin index/tool wiring, apps/desktop/src-tauri/src/android.rs environment, bundled Android resources.

**Interfaces:** `AndroidApkBuilder` provides inspect, prepare and build, accepts cwd/outputDir/task and AbortSignal, returns toolchain status or APK paths and logs. Reads BAMBAO_ROOTFS/BAMBAO_PROOT/PROOT_LOADER and app-specific build roots.

- [ ] Add regression tests for missing tools, architecture selection, wrapper/task handling and output export.
- [ ] Prepare verified/resumable ARM64 JDK/SDK/aapt2 environment using PRoot and tracked bootstrap resources.
- [ ] Execute project Gradle task with bounded logs, cancellation and per-environment install serialization.
- [ ] Export actual APK outputs to shared storage and return paths to the model.
- [ ] Wire a tool that can inspect, prepare and build directly from a conversation.

### Task 4 — Build and verify delivery

**Files:** Android build outputs and affected release-generation scripts.

- [ ] Install host build dependencies, run targeted tests and affected typechecks, build frontend/server.
- [ ] Generate Android project and runtime bundle, compile Rust/Kotlin and sign APK.
- [ ] Inspect signature, ABI, permissions, native assets and embedded local backend.
- [ ] Run emulator smoke checks including file picker and representative APK build where executable architecture permits.
- [ ] Review integrated code, fix actionable defects, deliver APK with SHA-256 and precise device verification limits.

### Follow-up — Phone tools in conversations

- [ ] Test that opening an app from a tool call starts or reuses an independent display and returns its frame. Verify that automatic Shell selection executes the command once.
- [ ] Ship the Android phone skill through Bambao's built-in skill loader. Enable phone tool access by default and retain the settings control.
- [ ] Save the Shell backend and the default export directory in Phone debugging. Use the current workspace and saved directory for conversational builds when the request omits them.
- [ ] Remove installed-app APK export. Show the paths of newly built APKs in the conversation.
- [ ] Rebuild with the existing local signing key. Verify the packaged skill, fresh install behavior, and settings on Android.
