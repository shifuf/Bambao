import { afterEach, expect, it, vi } from "vitest";
import { installSafeArea } from "../src/lib/viewport.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("refreshes every native safe edge on rotation and preserves explicit zero insets", () => {
	vi.useFakeTimers();
	const values = new Map<string, string>();
	const insets = { top: 24, bottom: 16, left: 0, right: 0 };
	const host = new EventTarget();
	Object.assign(host, {
		BambaoHost: {
			safeTop: () => insets.top,
			safeBottom: () => insets.bottom,
			safeLeft: () => insets.left,
			safeRight: () => insets.right,
		},
	});
	vi.stubGlobal("window", host);
	vi.stubGlobal("document", {
		documentElement: {
			style: {
				setProperty: (key: string, value: string) => values.set(key, value),
				removeProperty: (key: string) => values.delete(key),
			},
		},
	});
	installSafeArea();
	expect(Object.fromEntries(values)).toEqual({ "--safe-top": "24px", "--safe-bottom": "16px", "--safe-left": "0px", "--safe-right": "0px" });
	Object.assign(insets, { top: 0, bottom: 0, left: 32, right: 8 });
	host.dispatchEvent(new Event("bambao:insets"));
	expect(Object.fromEntries(values)).toEqual({ "--safe-top": "0px", "--safe-bottom": "0px", "--safe-left": "32px", "--safe-right": "8px" });
});
