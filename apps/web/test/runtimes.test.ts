import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/backend.ts", () => ({ isTauri: () => true, isAndroid: () => false, loadMode: () => "local" }));
const native = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
const server = vi.hoisted(() => ({ client: { rpc: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => null), router: undefined as undefined | { clientFor: (id: string) => unknown } } }));
vi.mock("../src/lib/store.ts", () => ({ useStore: { getState: () => ({ client: server.client }) } }));
vi.mock("@tauri-apps/api/core", () => native);
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
import { ensureRuntime, noteToolResult, useRuntimes } from "../src/lib/runtimes.ts";

const item = (id: string, over: Record<string, unknown> = {}) => ({
	id,
	name: id,
	description: "",
	version: "1",
	sizeMb: 10,
	installed: null,
	supported: true,
	hint: null,
	installing: false,
	system: null,
	notice: null,
	msvcInstallable: false,
	...over,
});

describe("noteToolResult", () => {
	beforeEach(() => {
		native.invoke.mockClear();
		server.client.rpc.mockClear();
		server.client.router = undefined;
		native.invoke.mockImplementation(async (cmd) => cmd === "runtime_list" ? useRuntimes.getState().items : undefined);
		useRuntimes.setState({ available: true, requests: {}, jobs: {}, items: [item("python"), item("go"), item("rust", { installed: "stable" })] as never });
	});
	afterEach(async () => {
		useRuntimes.setState((s) => ({ jobs: Object.fromEntries(Object.entries(s.jobs).map(([id, job]) => [id, { ...job, finished: true, ok: false, error: "cancelled" }])) }));
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	it("starts installing a missing conversation runtime without a confirmation prompt", async () => {
		noteToolResult("bash", { content: [{ type: "text", text: "bash: python3: command not found" }] });
		await vi.waitFor(() => expect(native.invoke).toHaveBeenCalledWith("runtime_install", { id: "python", localFile: null }));
		expect(useRuntimes.getState().requests).toEqual({});
		expect(useRuntimes.getState().jobs.python?.finished).toBe(false);
		noteToolResult("bash", "bash: python3: command not found");
		expect(native.invoke.mock.calls.filter(([cmd]) => cmd === "runtime_install")).toHaveLength(1);
	});

	it("understands PowerShell and the Windows Store stub", async () => {
		noteToolResult("powershell", "The term 'go' is not recognized as the name of a cmdlet");
		await vi.waitFor(() => expect(native.invoke).toHaveBeenCalledWith("runtime_install", { id: "go", localFile: null }));
	});

	it("stays quiet for installed runtimes, unknown commands and other tools", () => {
		noteToolResult("bash", "bash: cargo: command not found");
		noteToolResult("bash", "bash: foobar: command not found");
		noteToolResult("read", "python: command not found");
		expect(useRuntimes.getState().requests).toEqual({});
	});

	it("does nothing when this shell cannot install runtimes", () => {
		useRuntimes.setState({ available: false });
		noteToolResult("bash", "bash: python: command not found");
		expect(useRuntimes.getState().requests).toEqual({});
	});

	it("synchronizes the environment before continuing both chats waiting on one installation", async () => {
		noteToolResult("Bash", "python3: command not found", "first");
		noteToolResult("bash", "python: command not found", "second");
		await vi.waitFor(() => expect(native.invoke).toHaveBeenCalledWith("runtime_install", { id: "python", localFile: null }));
		expect(native.invoke.mock.calls.filter(([cmd]) => cmd === "runtime_install")).toHaveLength(1);
		expect(server.client.rpc).not.toHaveBeenCalled();
		useRuntimes.setState((s) => ({ items: s.items.map((i) => i.id === "python" ? { ...i, installed: "1" } : i), jobs: { ...s.jobs, python: { ...s.jobs.python!, finished: true, ok: true } } }));
		await vi.waitFor(() => expect(server.client.rpc.mock.calls).toEqual(expect.arrayContaining([
			["chat.prompt", expect.objectContaining({ sessionId: "first" })],
			["chat.prompt", expect.objectContaining({ sessionId: "second" })],
		])));
		expect(server.client.rpc.mock.calls[0]?.[0]).toBe("runtime.env");
		expect(server.client.rpc).toHaveBeenCalledWith("chat.prompt", expect.objectContaining({ sessionId: "first", delivery: "followUp" }));
		expect(server.client.rpc).toHaveBeenCalledWith("chat.prompt", expect.objectContaining({ sessionId: "second" }));
	});

	it("continues the queue after an installation is cancelled", async () => {
		const python = ensureRuntime("python");
		const failure = expect(python).rejects.toThrow("cancelled");
		const go = ensureRuntime("go");
		await vi.waitFor(() => expect(useRuntimes.getState().jobs.python).toBeDefined());
		expect(useRuntimes.getState().jobs.go).toBeUndefined();
		useRuntimes.setState((s) => ({ jobs: { ...s.jobs, python: { ...s.jobs.python!, finished: true, ok: false, error: "cancelled" } } }));
		await failure;
		await vi.waitFor(() => expect(useRuntimes.getState().jobs.go).toBeDefined());
		useRuntimes.setState((s) => ({ jobs: { ...s.jobs, go: { ...s.jobs.go!, finished: true, ok: true } } }));
		await go;
	});

	it("waits for a fresh install after an earlier attempt failed", async () => {
		useRuntimes.setState({ jobs: { python: { id: "python", finished: true, ok: false, error: "old failure" } as never } });
		const retry = ensureRuntime("python");
		let finished = false;
		void retry.then(() => { finished = true; }, () => { finished = true; });
		await vi.waitFor(() => expect(useRuntimes.getState().jobs.python?.finished).toBe(false));
		expect(finished).toBe(false);
		useRuntimes.setState((s) => ({ jobs: { python: { ...s.jobs.python!, finished: true, ok: true } } }));
		await retry;
	});

	it("leaves remote shared conversations to their owning server", async () => {
		server.client.router = { clientFor: () => ({}) };
		noteToolResult("bash", "python3: command not found", "shared-chat");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(native.invoke).not.toHaveBeenCalled();
	});
});
