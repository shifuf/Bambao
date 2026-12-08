import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { RELEASE_REPOSITORY, ownUpdateManifest, releaseAssetUrl } from "../src/lib/update-source.ts";

it("accepts update assets only from this project's releases", () => {
	expect(RELEASE_REPOSITORY).toBe("shifuf/Bambao");
	expect(releaseAssetUrl("https://github.com/shifuf/Bambao/releases/download/v0.43.3/Bambao-android.apk")).toBeTruthy();
	for (const url of [
		"https://github.com/Mouseww/Bambao/releases/download/v0.43.3/Bambao-android.apk",
		"https://github.com/shifuf/Bambao/releases/../other/app.apk",
		"https://github.com.evil.test/shifuf/Bambao/releases/download/v1/app.apk",
		"http://github.com/shifuf/Bambao/releases/download/v1/app.apk",
		"https://github.com/shifuf/Bambao/releases/download/v1/app.apk?redirect=upstream",
	]) expect(releaseAssetUrl(url)).toBeNull();
});

it("rejects desktop manifests that include an upstream platform package", () => {
	const fork = "https://github.com/shifuf/Bambao/releases/download/v0.43.3/Bambao.exe";
	const upstream = "https://github.com/Mouseww/Bambao/releases/download/v0.43.3/Bambao.exe";
	expect(ownUpdateManifest({ platforms: { "windows-x86_64": { url: fork } } })).toBe(true);
	expect(ownUpdateManifest({ platforms: { "windows-x86_64": { url: upstream } } })).toBe(false);
	expect(ownUpdateManifest({ platforms: { "windows-x86_64": { url: fork }, "linux-x86_64": { url: upstream } } })).toBe(false);
	expect(ownUpdateManifest({ url: fork })).toBe(true);
	expect(ownUpdateManifest({})).toBe(false);
});

it("uses the fork for native updater endpoints and mobile download permissions", () => {
	const config = JSON.parse(readFileSync(new URL("../../desktop/src-tauri/tauri.conf.json", import.meta.url), "utf8"));
	const mobile = readFileSync(new URL("../../desktop/src-tauri/capabilities/mobile.json", import.meta.url), "utf8");
	expect(config.plugins.updater.endpoints.every((url: string) => url.includes("github.com/shifuf/Bambao/releases/"))).toBe(true);
	expect(mobile).toContain("github.com/shifuf/Bambao/releases/");
	expect(mobile).not.toContain("github.com/Mouseww/");
});
