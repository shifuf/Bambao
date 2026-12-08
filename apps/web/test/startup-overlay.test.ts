import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];

function startup() {
	const root = { childNodes: [] as object[] };
	const overlays: { textContent: string; style: { cssText: string }; remove(): void }[] = [];
	const listeners = new Map<string, (event: object) => void>();
	let timeout: () => void = () => {};
	let mutation: () => void = () => {};
	const document = {
		getElementById: () => root,
		createElement: () => {
			const element = { textContent: "", style: { cssText: "" }, remove: () => { overlays.splice(overlays.indexOf(element), 1); } };
			return element;
		},
		body: { appendChild: (element: typeof overlays[number]) => overlays.push(element) },
		documentElement: {},
	};
	runInNewContext(script, {
		document,
		navigator: { userAgent: "Android test WebView" },
		window: { addEventListener: (name: string, callback: (event: object) => void) => listeners.set(name, callback) },
		setTimeout: (callback: () => void) => { timeout = callback; },
		MutationObserver: class {
			constructor(callback: () => void) { mutation = callback; }
			observe() {}
			disconnect() {}
		},
	});
	return { root, overlays, listeners, timeout: () => timeout(), render: () => { root.childNodes.push({}); mutation(); } };
}

describe("startup error overlay", () => {
	it("releases the screen when the interface renders after the startup timeout", () => {
		const page = startup();
		page.timeout();
		expect(page.overlays).toHaveLength(1);
		page.render();
		expect(page.overlays).toHaveLength(0);
	});

	it("keeps a startup error visible while the interface is unavailable", () => {
		const page = startup();
		page.listeners.get("error")!({ message: "Cannot load module" });
		page.timeout();
		expect(page.overlays).toHaveLength(1);
		expect(page.overlays[0].textContent).toContain("Cannot load module");
	});

	it("allows an already rendered interface to keep the screen", () => {
		const page = startup();
		page.render();
		page.timeout();
		expect(page.overlays).toHaveLength(0);
	});
});
