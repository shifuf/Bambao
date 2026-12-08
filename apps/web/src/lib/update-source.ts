/** App updates are published by this fork. Upstream is merged into source before building. */
export const RELEASE_REPOSITORY = "shifuf/Bambao";
export const RELEASES_API = `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases`;

export function releaseAssetUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search || url.hash) return null;
		if (!url.pathname.startsWith(`/${RELEASE_REPOSITORY}/releases/download/`)) return null;
		return url.href;
	} catch {
		return null;
	}
}

/** Check all platform URLs before handing a signed desktop manifest to the updater. */
export function ownUpdateManifest(manifest: Record<string, unknown>): boolean {
	const platforms = manifest.platforms;
	if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) return !!releaseAssetUrl(manifest.url);
	const values = Object.values(platforms);
	return values.length > 0 && values.every((entry) => entry && typeof entry === "object" && releaseAssetUrl((entry as { url?: unknown }).url));
}
