import { afterEach, describe, expect, it, vi } from "vitest";
import { pickNativeFolder, setNativeConversation } from "../src/lib/native.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("sends the current chat title, running state and language to the Android notification", () => {
	const conversation = vi.fn();
	vi.stubGlobal("window", { BambaoHost: { conversation } });
	setNativeConversation("  调试系统时钟  ", true, "zh");
	expect(conversation).toHaveBeenCalledWith("调试系统时钟", true, "zh");
	setNativeConversation("新标题", false, "zh");
	expect(conversation).toHaveBeenLastCalledWith("新标题", false, "zh");
	vi.stubGlobal("window", {});
	expect(() => setNativeConversation("无原生桥接", false, "en")).not.toThrow();
});

describe("Android folder selection", () => {
	it("receives a synchronous native callback because the listener exists before the bridge call", async () => {
		const host = new EventTarget();
		Object.assign(host, {
			BambaoHost: {
				pickFolder(id: string) {
					host.dispatchEvent(new CustomEvent("bambao:folder-picked", { detail: { id, path: "/storage/emulated/0/Projects" } }));
				},
			},
		});
		vi.stubGlobal("window", host);
		expect(await pickNativeFolder()).toBe("/storage/emulated/0/Projects");
	});

	it("returns null on cancellation and removes its result listener", async () => {
		const host = new EventTarget();
		const remove = vi.spyOn(host, "removeEventListener");
		Object.assign(host, {
			BambaoHost: {
				pickFolder(id: string) {
					host.dispatchEvent(new CustomEvent("bambao:folder-picked", { detail: { id, path: null } }));
				},
			},
		});
		vi.stubGlobal("window", host);
		expect(await pickNativeFolder()).toBeNull();
		expect(remove).toHaveBeenCalledWith("bambao:folder-picked", expect.any(Function));
	});

	it("rejects an aborted selection and ignores callbacks for another request", async () => {
		const host = new EventTarget();
		Object.assign(host, {
			BambaoHost: {
				pickFolder() {
					host.dispatchEvent(new CustomEvent("bambao:folder-picked", { detail: { id: "unrelated", path: "/wrong" } }));
				},
			},
		});
		vi.stubGlobal("window", host);
		const controller = new AbortController();
		const result = pickNativeFolder(undefined, controller.signal);
		controller.abort();
		await expect(result).rejects.toMatchObject({ name: "AbortError" });
	});

	it("releases the callback listener when the Android chooser never answers", async () => {
		vi.useFakeTimers();
		const host = new EventTarget();
		const remove = vi.spyOn(host, "removeEventListener");
		Object.assign(host, { BambaoHost: { pickFolder() {} } });
		vi.stubGlobal("window", host);
		const result = expect(pickNativeFolder()).rejects.toThrow(/timed out/i);
		await vi.advanceTimersByTimeAsync(600_000);
		await result;
		expect(remove).toHaveBeenCalledWith("bambao:folder-picked", expect.any(Function));
	});
});
