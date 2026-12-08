/**
 * Bridge the Android shell injects into the WebView (see `MainActivity` in
 * apps/desktop/scripts/android-runtime.ts). It lets the page tell the system bars how to look, which the
 * shell cannot work out on its own: the app theme is a user preference, unrelated to the phone's dark mode.
 */
interface AndroidHost {
	/** Refresh the ongoing service notification when the current conversation changes. */
	conversation?: (title: string, running: boolean, language: string) => void;
	/** True for a dark app theme (light bar icons); false for a light one (dark bar icons). */
	theme?: (dark: boolean) => void;
	/** Saves a download link into the phone's Downloads folder via DownloadManager. */
	download?: (url: string, name: string) => void;
	/** Status bar height in CSS px (the WebView reports 0 for safe-area-inset-top without a cutout). */
	safeTop?: () => number;
	safeBottom?: () => number;
	safeLeft?: () => number;
	safeRight?: () => number;
	/** Opens ACTION_OPEN_DOCUMENT_TREE and sends bambao:folder-picked with this request id. */
	pickFolder?: (requestId: string, start: string) => void;
	storageAccess?: () => boolean;
	requestStorageAccess?: () => void;
	/** Plays a short system haptic click without needing VIBRATE permission. */
	haptic?: (kind: string) => void;
	/** Opens a folder in the phone's Files app; false when no Files app could show it. */
	openFolder?: (path: string) => boolean;
}

export function setNativeConversation(title: string, running: boolean, language: "zh" | "en"): void {
	try {
		window.BambaoHost?.conversation?.(title.trim().slice(0, 200), running, language);
	} catch {
		// A previous Android build may not implement this bridge method yet.
	}
}

declare global {
	interface Window {
		BambaoHost?: AndroidHost;
		/**
		 * The other direction: the shell asks the page what a back gesture should close (lib/back.ts answers, and
		 * `false` means the shell backgrounds the app).
		 */
		BambaoBack?: () => boolean;
	}
}

/**
 * Shows a folder in the phone's own Files app. Resolves false where there is no such bridge (every other platform) or
 * the phone could not show it, so the caller can use its usual way or fall back to the in-app folder view.
 */
export function openFolderInFiles(path: string): boolean {
	try {
		return window.BambaoHost?.openFolder?.(path) === true;
	} catch {
		return false;
	}
}

/** Waits for Android's folder chooser. A null path means the user cancelled. */
export function pickNativeFolder(start?: string, signal?: AbortSignal): Promise<string | null> {
	return new Promise((resolve, reject) => {
		const pick = window.BambaoHost?.pickFolder;
		if (!pick) return reject(new Error("This Android shell does not support the system folder picker. Update Bambao."));
		if (signal?.aborted) return reject(new DOMException("Folder selection cancelled", "AbortError"));
		const id = crypto.randomUUID();
		const cleanup = () => {
			window.removeEventListener("bambao:folder-picked", result);
			signal?.removeEventListener("abort", abort);
			clearTimeout(timer);
		};
		const abort = () => {
			cleanup();
			reject(new DOMException("Folder selection cancelled", "AbortError"));
		};
		const result = (event: Event) => {
			const detail = (event as CustomEvent<{ id: string; path?: string | null; error?: string }>).detail;
			if (detail?.id !== id) return;
			cleanup();
			if (detail.error) reject(new Error(detail.error));
			else resolve(detail.path ?? null);
		};
		const timer = setTimeout(() => {
			cleanup();
			reject(new Error("Folder selection timed out. Try opening the system picker again."));
		}, 10 * 60_000);
		window.addEventListener("bambao:folder-picked", result);
		signal?.addEventListener("abort", abort, { once: true });
		try {
			pick.call(window.BambaoHost, id, start ?? "");
		} catch (error) {
			cleanup();
			reject(error);
		}
	});
}

export function hasNativeStorageAccess(): boolean {
	try {
		return window.BambaoHost?.storageAccess?.() === true;
	} catch {
		return false;
	}
}

export function requestNativeStorageAccess(): void {
	if (!window.BambaoHost?.requestStorageAccess) throw new Error("Storage access settings require a newer Android shell.");
	window.BambaoHost.requestStorageAccess();
}

let frameDark: boolean | null = null;

/** Tells the shell the resolved theme: the Android system bars, and the window border of the Windows desktop app. A no-op in browsers. */
export function syncNativeTheme(dark: boolean): void {
	try {
		window.BambaoHost?.theme?.(dark);
	} catch {
		// A refused call means the bridge is missing or changed; the UI has to keep working either way.
	}
	if (frameDark === dark || window.BambaoHost || !("__TAURI_INTERNALS__" in window)) return;
	frameDark = dark;
	// The system draws the whole window frame (win_frame.rs); the page only reports the theme and always fills the window.
	void import("@tauri-apps/api/core")
		.then(({ invoke }) => invoke("frame_theme", { dark }))
		.catch(() => {
			// An older shell without the command keeps its default border.
		});
}

/**
 * macOS hides the traffic lights in full screen, so the room the title bars keep for them is empty space there.
 * `data-fullscreen` on <html> lets the CSS drop that room (`.mac-lights`, styles.css) while the window is full screen.
 */
export function watchFullscreen(): void {
	if (!("__TAURI_INTERNALS__" in window) || window.BambaoHost) return;
	void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
		const win = getCurrentWindow();
		let timer = 0;
		const read = () =>
			void win
				.isFullscreen()
				.then((on) => {
					if (on) document.documentElement.dataset.fullscreen = "";
					else delete document.documentElement.dataset.fullscreen;
				})
				.catch(() => undefined);
		const soon = () => {
			window.clearTimeout(timer);
			timer = window.setTimeout(read, 60);
		};
		read();
		void win.onResized(soon).catch(() => undefined);
	});
}
