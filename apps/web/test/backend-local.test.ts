import { afterEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async (cmd: string) => cmd === "local_supported" ? true : { port: 12345, token: "local-token" } }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../src/lib/splash.ts", () => ({ setSplashStatus: () => {} }));
vi.mock("../src/lib/errors.ts", () => ({ localizeError: (text: string) => text }));
vi.mock("../src/lib/i18n.ts", () => ({ defineMessages: (messages: unknown) => messages, tr: () => "" }));
import { discoverBackend } from "../src/lib/backend.ts";

afterEach(() => vi.unstubAllGlobals());

it("starts the embedded backend on a fresh Android install", async () => {
	const storage = new Map<string, string>();
	vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
	vi.stubGlobal("navigator", { userAgent: "Android" });
	vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
	expect(await discoverBackend()).toMatchObject({ httpBase: "http://127.0.0.1:12345", label: "local" });
	expect(storage.get("bambao.mode")).toBe("local");
});
