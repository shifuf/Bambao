import type { RuntimeInfo } from "@bambao/protocol";
import { beforeEach, expect, it, vi } from "vitest";

const noop = () => undefined;
vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop }), addEventListener: noop, removeEventListener: noop, innerWidth: 400 });
vi.stubGlobal("localStorage", { getItem: () => null, setItem: noop, removeItem: noop });
vi.stubGlobal("document", { documentElement: { classList: { add: noop, remove: noop, toggle: noop }, style: { setProperty: noop }, dataset: {} }, querySelector: () => ({ setAttribute: noop }), createElement: () => ({ setAttribute: noop }), head: { append: noop }, addEventListener: noop, removeEventListener: noop });

const store = await import("../src/lib/store.ts");
const missing = (id = "codex"): RuntimeInfo => ({ id, name: id, kind: id as RuntimeInfo["kind"], health: { available: false, missing: true, installable: true, reason: "spawn codex EACCES" }, capabilities: {} as never });
const rpc = vi.fn();

beforeEach(() => {
	rpc.mockReset();
	store.useStore.setState({ client: { rpc } as never, runtimes: [missing()], draftRuntime: "pi", draftAgentId: "pi", session: null });
});

it.each(["codex", "claude-code"])("installs and validates %s when selected from the draft picker", async (id) => {
	const agent = missing(id);
	rpc.mockImplementation(async (method) => {
		if (method === "agent.install") return { command: `/app/bin/${id}` };
		if (method === "runtime.list") return [{ ...agent, health: { available: true, version: "1.0.0" } }];
		if (method === "runtime.models") return [];
		throw new Error(`Unexpected RPC ${method}`);
	});
	await store.selectRuntime(agent, "draft");
	expect(rpc).toHaveBeenCalledWith("agent.install", { kind: id, agent: id });
	expect(store.useStore.getState()).toMatchObject({ draftRuntime: id, draftAgentId: id });
	expect(store.useStore.getState().runtimes[0]?.health.available).toBe(true);
});

it("keeps the selection when installation fails and lets a later selection retry", async () => {
	rpc.mockRejectedValueOnce(new Error("download interrupted"));
	await expect(store.selectRuntime(missing(), "draft")).rejects.toThrow("download interrupted");
	expect(store.useStore.getState().draftAgentId).toBe("pi");
	rpc.mockImplementation(async (method) => method === "agent.install" ? { command: "/app/bin/codex" } : method === "runtime.list" ? [{ ...missing(), health: { available: true } }] : []);
	await store.selectRuntime(missing(), "draft");
	expect(store.useStore.getState().draftAgentId).toBe("codex");
});

it("surfaces the real health failure when the installed CLI still cannot start", async () => {
	rpc.mockImplementation(async (method) => method === "agent.install" ? { command: "/app/bin/codex" } : [missing()]);
	await expect(store.selectRuntime(missing(), "draft")).rejects.toThrow("spawn codex EACCES");
	expect(store.useStore.getState().draftAgentId).toBe("pi");
});

it("selects an already available client without reinstalling it", async () => {
	rpc.mockResolvedValue([]);
	await store.selectRuntime({ ...missing(), health: { available: true } }, "draft");
	expect(rpc).not.toHaveBeenCalledWith("agent.install", expect.anything());
	expect(store.useStore.getState().draftAgentId).toBe("codex");
});

it("keeps an unavailable non-installable client disabled", async () => {
	await expect(store.selectRuntime({ ...missing(), health: { available: false, installable: false, reason: "npm missing" } }, "draft")).rejects.toThrow("npm missing");
	expect(rpc).not.toHaveBeenCalled();
});

it("does not install on this device for a conversation owned by another server", async () => {
	store.useStore.setState({ client: { rpc, clientFor: () => ({}) } as never, session: { id: "shared", messages: [], tools: {} } as never });
	await expect(store.selectRuntime(missing(), "session")).rejects.toThrow();
	expect(rpc).not.toHaveBeenCalled();
});

it("keeps the current draft when the user navigates to another chat during installation", async () => {
	let finishInstall!: () => void;
	rpc.mockImplementation(async (method) => {
		if (method === "agent.install") await new Promise<void>((resolve) => { finishInstall = resolve; });
		return method === "runtime.list" ? [{ ...missing(), health: { available: true } }] : {};
	});
	const selecting = store.selectRuntime(missing(), "draft");
	store.useStore.setState({ session: { id: "other", messages: [], tools: {} } as never });
	finishInstall();
	await selecting;
	expect(store.useStore.getState().draftAgentId).toBe("pi");
	expect(store.useStore.getState().session?.id).toBe("other");
});
