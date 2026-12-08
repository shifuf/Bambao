import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginTool, PluginToolContext, StreamPublishOptions } from "@bambao/plugin-sdk";
import { AndroidDevice, registerAndroidDevice, type AndroidAgentSettings } from "../src/android-device.ts";
import { registerAndroidBuildTools } from "../src/android-build-tools.ts";
import { AndroidApkBuilder } from "../src/android-build.ts";
import { AuditLog } from "../src/audit.ts";
import computerUse from "../src/index.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(reply: (path: string, body: Record<string, unknown>) => unknown) {
	const dir = await mkdtemp(join(tmpdir(), "bambao-device-"));
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const requests: { path: string; auth?: string; body: Record<string, unknown> }[] = [];
	const server: Server = createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const body = JSON.parse(raw);
		requests.push({ path: req.url!, auth: req.headers.authorization, body });
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify(await reply(req.url!, body)));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	);
	const address = server.address() as { port: number };
	const file = join(dir, "host.json");
	await writeFile(file, JSON.stringify({ url: `http://127.0.0.1:${address.port}`, token: "private-device-token" }));
	return { device: new AndroidDevice(file), requests, file, dir };
}

function chatTools(device: AndroidDevice, file: string) {
	const tools = new Map<string, PluginTool>();
	const routes = new Map<string, (params: Record<string, unknown>) => unknown>();
	const viewers = new Map<string, number>();
	const published: { topic: string; data: unknown; options?: StreamPublishOptions }[] = [];
	let onWatch: ((topic: string, count: number) => void) | undefined;
	let onSettled: ((sessionId: string) => void | Promise<void>) | undefined;
	let guard: ((event: { toolName: string; input: Record<string, unknown> }) => unknown) | undefined;
	const ctx = {
		extension(factory: (api: unknown) => void) { factory({ on(_event: string, fn: typeof guard) { guard = fn; } }); },
		rpc(name: string, run: (params: Record<string, unknown>) => unknown) { routes.set(name, run); },
		onDispose(fn: () => void | Promise<void>) { cleanup.push(async () => fn()); },
		onSessionSettled(fn: (sessionId: string) => void | Promise<void>) { onSettled = fn; },
		tools: { register(tool: PluginTool) { tools.set(tool.name, tool); } },
		stream: {
			publish(topic: string, data: unknown, options?: StreamPublishOptions) { published.push({ topic, data: structuredClone(data), options }); },
			watchers: (topic: string) => viewers.get(topic) ?? 0,
			onWatch(fn: (topic: string, count: number) => void) { onWatch = fn; },
		},
	} as unknown as PluginContext;
	const audit = new AuditLog(`${file}.audit`);
	cleanup.push(() => audit.flush());
	const settings: AndroidAgentSettings = { agentTools: true, shellBackend: "auto", apkOutputDir: join(tmpdir(), "bambao-exports") };
	const options = {
		ready: Promise.resolve(), settings: () => settings, paused: () => false,
		setSettings: async (patch: Partial<AndroidAgentSettings>) => { Object.assign(settings, patch); }, audit,
	};
	registerAndroidDevice(ctx, device, options);
	const context: PluginToolContext = {
		cwd: tmpdir(), sessionId: "test", hasUI: false,
		ui: { confirm: async () => false, select: async () => undefined, input: async () => undefined, notify() {} },
	};
	return { ctx, tools, routes, context, published, guard: (event: { toolName: string; input: Record<string, unknown> }) => guard?.(event), settle: (sessionId: string) => onSettled?.(sessionId), watch(topic: string, count = 1) {
		viewers.set(topic, count);
		onWatch?.(topic, count);
	} };
}

describe("local Android device host", () => {
	it("rejects main-screen commands before calling the native service", async () => {
		const { device, requests } = await fixture(() => ({ exitCode: 0 }));
		await expect(device.shell({ command: "am start -n com.android.settings/.Settings", backend: "root" })).rejects.toThrow(/virtual screen/i);
		expect(requests).toHaveLength(0);
	});
	it("blocks direct desktop and shell GUI tools while leaving virtual screen tools available", async () => {
		const { device, file } = await fixture(() => ({}));
		const { guard } = chatTools(device, file);
		expect(guard({ toolName: "bash", input: { command: "su -c 'am start -n com.android.settings/.Settings'" } })).toMatchObject({ block: true });
		expect(guard({ toolName: "computer_launch", input: { app: "Settings" } })).toMatchObject({ block: true });
		expect(guard({ toolName: "device_open", input: { target: "com.android.settings" } })).toMatchObject({ block: true });
		expect(guard({ toolName: "device_screenshot", input: {} })).toMatchObject({ block: true });
		expect(guard({ toolName: "device_run", input: { command: "su -c 'am start -n com.android.settings/.Settings'" } })).toMatchObject({ block: true });
		expect(guard({ toolName: "device_run", input: { command: "pm list packages" } })).toBeUndefined();
		expect(guard({ toolName: "phone_apps", input: { action: "open", packageName: "com.android.settings" } })).toBeUndefined();
		expect(guard({ toolName: "bash", input: { command: "pm list packages" } })).toBeUndefined();
	});
	it("authenticates JSON requests and preserves nonzero shell exit codes", async () => {
		const { device, requests } = await fixture(() => ({ stdout: "out", stderr: "failure", exitCode: 7 }));
		expect(await device.shell({ command: "id", backend: "root", timeoutMs: 1000 })).toMatchObject({ stdout: "out", stderr: "failure", exitCode: 7 });
		expect(requests[0]).toMatchObject({ path: "/shell", auth: "Bearer private-device-token", body: { command: "id", backend: "root", timeoutMs: 1000 } });
	});

	it("refuses remote host configuration before sending the privileged credential", async () => {
		const { device, requests, file } = await fixture(() => ({}));
		await writeFile(file, JSON.stringify({ url: "https://example.com", token: "private-device-token" }));
		await expect(device.status()).rejects.toThrow(/loopback/i);
		expect(requests).toHaveLength(0);
	});

	it("does not send the host token to an absolute endpoint on another host", async () => {
		const { device, requests } = await fixture(() => ({}));
		await expect(device.request("https://example.com/status")).rejects.toThrow(/loopback/i);
		expect(requests).toHaveLength(0);
	});

	it("keeps virtual input on the service-owned display when a caller supplies display zero", async () => {
		const { device, requests } = await fixture((path) =>
			path === "/display/create" ? { displayId: 7, width: 720, height: 1280 } : { displayId: 7, sent: true },
		);
		await device.display("create", { width: 720, height: 1280, density: 240 });
		expect(await device.display("input", { displayId: 0, action: "tap", x: 10, y: 20 })).toMatchObject({ displayId: 7, sent: true });
		expect(requests.find((request) => request.path === "/display/input")?.body).toEqual({ action: "tap", x: 10, y: 20 });
	});

	it("rejects display zero and refuses input without an independent display", async () => {
		const { device, requests } = await fixture((path) =>
			path === "/display/create" ? { displayId: 0, width: 720, height: 1280 } : { display: { active: true, displayId: 0 } },
		);
		await expect(device.display("create", { width: 720, height: 1280, density: 240 })).rejects.toThrow(/display/i);
		await expect(device.display("input", { action: "tap", x: 1, y: 1 })).rejects.toThrow(/display/i);
		expect(requests.some((r) => r.path === "/display/input")).toBe(false);
	});

	it("sends cancellation to the host with the same shell request id", async () => {
		let started!: () => void;
		const running = new Promise<void>((resolve) => {
			started = resolve;
		});
		let finish!: () => void;
		const waiting = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const { device, requests } = await fixture(async (path) => {
			if (path === "/shell") {
				started();
				await waiting;
				return { stdout: "", stderr: "cancelled", exitCode: 130 };
			}
			finish();
			return { cancelled: true };
		});
		const controller = new AbortController();
		const result = device.shell({ command: "sleep 30", backend: "root" }, controller.signal);
		await running;
		controller.abort();
		await expect(result).rejects.toThrow();
		await waiting;
		expect(requests.find((r) => r.path === "/shell/cancel")?.body.id).toBe(requests[0]!.body.id);
	});

	it("cancels a shell job before its asynchronous host configuration read finishes", async () => {
		const { device, requests } = await fixture(() => ({ cancelled: true }));
		const result = device.shell({ id: "cancel-before-start", command: "touch /must-not-exist", backend: "root" });
		const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" });
		await device.cancelShell("cancel-before-start");
		await rejected;
		expect(requests.map((request) => request.path)).toEqual(["/shell/cancel"]);
	});

	it("bounds model shell output while preserving the exit code and original output lengths", async () => {
		const { device, file } = await fixture(() => ({ stdout: "a".repeat(50_000), stderr: "b".repeat(40_000), exitCode: 7 }));
		const { tools, context } = chatTools(device, file);
		const result = await tools.get("phone_shell")!.execute("call", { command: "output", backend: "root" }, undefined, undefined, context);
		const content = result.content[0]!;
		expect(content.type).toBe("text");
		const value = JSON.parse(content.type === "text" ? content.text : "{}");
		expect(value).toMatchObject({ exitCode: 7, stdoutChars: 50_000, stderrChars: 40_000, outputTruncated: true });
		expect(value.stdout).toHaveLength(24_000);
		expect(value.stderr).toHaveLength(24_000);
	});

	it("starts a display and returns a frame when the model opens an installed app", async () => {
		const { device, file, requests } = await fixture((path) => {
			if (path === "/display/ensure") return { active: true, displayId: 5, width: 720, height: 1280 };
			if (path === "/display/launch") return { displayId: 5, exitCode: 0 };
			return { displayId: 5, width: 720, height: 1280, base64: "AQID", mime: "image/png" };
		});
		const { tools, context } = chatTools(device, file);
		const result = await tools.get("phone_apps")!.execute("open", { action: "open", packageName: "com.android.settings" }, undefined, undefined, context);
		expect(requests.map((r) => r.path)).toEqual(["/display/ensure", "/display/launch", "/display/frame"]);
		expect(requests[1]?.body.packageName).toBe("com.android.settings");
		expect(result.content).toContainEqual({ type: "image", data: "AQID", mimeType: "image/png" });
	});

	it("uses the same lazy display path for direct model launches and can stop it without creating one", async () => {
		const { device, file, requests } = await fixture(() => ({ active: true, displayId: 5 }));
		const { tools, context } = chatTools(device, file);
		const display = tools.get("phone_display")!;
		await display.execute("launch", { action: "launch", packageName: "com.android.settings" }, undefined, undefined, context);
		await display.execute("stop", { action: "stop" }, undefined, undefined, context);
		expect(requests.map((r) => r.path)).toEqual(["/display/ensure", "/display/launch", "/display/stop"]);
	});

	it("streams changing frames to the owning conversation during launch, before returning a model screenshot", async () => {
		let finishLaunch!: () => void;
		const launching = new Promise<void>((resolve) => { finishLaunch = resolve; });
		let sequence = 0;
		const { device, file, requests } = await fixture(async (path, body) => {
			if (path === "/display/launch") await launching;
			const screen = { active: true, displayId: 5, width: 720, height: 1280 };
			if (path === "/display/preview") {
				expect(body.expectedDisplayId).toBe(5);
				return { ...screen, sequence: ++sequence, base64: Buffer.from([255, 216, sequence, 255, 217]).toString("base64") };
			}
			return { ...screen, base64: "AQID", mime: "image/png" };
		});
		const { tools, context, published, watch } = chatTools(device, file);
		const topic = `android.screen.${context.sessionId}`;
		watch(topic);
		watch("android.screen.another-chat");
		const opening = tools.get("phone_apps")!.execute("open", { action: "open", packageName: "com.android.settings" }, undefined, undefined, context);
		void opening.catch(() => undefined);
		try {
			await vi.waitFor(() => expect(published.filter((entry) => entry.options?.binary).length).toBeGreaterThanOrEqual(2));
			const frames = published.filter((entry) => entry.options?.binary);
			expect(frames.map((entry) => entry.topic)).toEqual(frames.map(() => topic));
			expect(frames[0]?.options).toMatchObject({ droppable: true, binary: Buffer.from([255, 216, 1, 255, 217]) });
			expect(frames[1]?.data).toMatchObject({ type: "frame", displayId: 5, sequence: 2 });
			expect(requests.some((request) => request.path === "/display/frame")).toBe(false);
		} finally { finishLaunch(); }
		await expect(opening).resolves.toMatchObject({ content: expect.arrayContaining([{ type: "image", data: "AQID", mimeType: "image/png" }]) });
		watch(topic, 0);
		await vi.waitFor(() => expect(sequence).toBeGreaterThanOrEqual(2));
		const previous = sequence;
		await new Promise((resolve) => setTimeout(resolve, 230));
		expect(sequence).toBe(previous);
	});

	it("hands input to the user after an in-flight AI gesture, then asks the AI to observe again", async () => {
		let sent!: () => void;
		const aiSent = new Promise<void>((resolve) => { sent = resolve; });
		let finish!: () => void;
		const aiFinishing = new Promise<void>((resolve) => { finish = resolve; });
		const { device, file, requests } = await fixture(async (path, body) => {
			if (path === "/display/input" && body.x === 12) { sent(); await aiFinishing; }
			return { active: true, displayId: 5, width: 720, height: 1280, base64: "AQID", mime: "image/png" };
		});
		const { tools, routes, context } = chatTools(device, file);
		const display = tools.get("phone_display")!;
		const tap = (x: number) => display.execute("tap", { action: "input", inputAction: "tap", x, y: 20 }, undefined, undefined, context);
		await display.execute("create", { action: "create" }, undefined, undefined, context);
		const target = { sessionId: context.sessionId, displayId: 5 };
		const control = async (action: string) => routes.get("android.display.control")!({ ...target, action });
		const manualInput = async (scope = target) => routes.get("android.display.manualInput")!({ ...scope, input: { action: "tap", x: 25, y: 30 } });
		const aiTap = tap(12);
		void aiTap.catch(() => undefined);
		await aiSent;
		try {
			const takeover = control("takeover");
			void takeover.catch(() => undefined);
			await expect(manualInput()).rejects.toThrow(/control/i);
			await expect(tap(13)).rejects.toThrow(/control/i);
			finish();
			await aiTap;
			await expect(takeover).resolves.toMatchObject({ control: "manual" });
			await expect(manualInput({ ...target, sessionId: "another-chat" })).rejects.toThrow(/conversation/i);
			await expect(manualInput({ ...target, displayId: 0 })).rejects.toThrow(/display/i);
			await manualInput();
			await expect(tap(14)).rejects.toThrow(/control/i);
			await control("resume");
			await expect(tap(15)).rejects.toThrow(/frame/i);
			await display.execute("frame", { action: "frame" }, undefined, undefined, context);
			await tap(16);
			expect(requests.filter((request) => request.path === "/display/input").map((request) => request.body.x)).toEqual([12, 25, 16]);
			expect(requests.find((request) => request.body.x === 25)?.body.expectedDisplayId).toBe(5);
		} finally { finish(); }
	});

	it("closes the display when the owning run settles even during manual control, without a settings creation route", async () => {
		const { device, file, requests } = await fixture((path) => path === "/display/stop"
			? { stopped: true }
			: { active: true, displayId: 5, width: 720, height: 1280 });
		const { tools, routes, context, published, settle, watch } = chatTools(device, file);
		const sessionId = context.sessionId!;
		watch(`android.screen.${sessionId}`);
		await tools.get("phone_display")!.execute("create", { action: "create" }, undefined, undefined, context);
		await routes.get("android.display.control")!({ sessionId, displayId: 5, action: "takeover" });
		await settle("another-chat");
		expect(requests.some((request) => request.path === "/display/stop")).toBe(false);
		await settle(sessionId);
		expect(requests.find((request) => request.path === "/display/stop")?.body.expectedDisplayId).toBe(5);
		expect(published.at(-1)?.data).toEqual({ type: "state", screen: null });
		expect(routes.has("android.display.create")).toBe(false);
		expect(routes.has("android.display.ensure")).toBe(false);
	});

	it.each([
		{ root: true, expected: "root" },
		{ root: false, expected: "adb" },
	])("selects $expected for a model Shell call without repeating the command", async ({ root, expected }) => {
		const { device, file, requests } = await fixture((path) => path === "/status"
			? { root: { authorized: root }, adb: { available: true, devices: ["127.0.0.1:5555 device product:test"] }, display: { active: false } }
			: { stdout: "", stderr: "failed", exitCode: 7 });
		const { tools, context } = chatTools(device, file);
		const result = await tools.get("phone_shell")!.execute("shell", { command: "id" }, undefined, undefined, context);
		expect(requests.map((r) => r.path)).toEqual(["/status", "/shell"]);
		expect(requests[1]?.body.backend).toBe(expected);
		expect(result.details).toMatchObject({ backend: expected, exitCode: 7 });
	});

	it("does not expose installed app export to conversation tools or settings RPCs", async () => {
		const { device, file, requests } = await fixture(() => ({ paths: ["unexpected.apk"] }));
		const { tools, routes, context } = chatTools(device, file);
		expect(routes.has("android.export")).toBe(false);
		await expect(tools.get("phone_apps")!.execute("export", { action: "export", packageName: "com.android.settings", outputDir: tmpdir() }, undefined, undefined, context)).rejects.toThrow();
		expect(requests).toHaveLength(0);
	});

	it("uses the conversation workspace and configured output folder for APK builds", async () => {
		const { device, file, dir } = await fixture(() => ({}));
		vi.stubEnv("BAMBAO_ANDROID_BUILD_HOME", dir);
		const { ctx, tools, context } = chatTools(device, file);
		const output = join(dir, "my-apks");
		const build = vi.spyOn(AndroidApkBuilder.prototype, "build").mockResolvedValue({ status: "success", apks: [], logs: "" });
		const options = { ready: Promise.resolve(), outputDir: () => output };
		registerAndroidBuildTools(ctx, options);
		const tool = tools.get("android_apk_build")!;
		await tool.execute("build", { action: "build" }, undefined, undefined, context);
		expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: context.cwd, outputDir: output }));
		await tool.execute("build-other", { action: "build", cwd: dir, outputDir: join(dir, "override") }, undefined, undefined, context);
		expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: dir, outputDir: join(dir, "override") }));
	});

	it("enables phone tools by default and restores saved phone settings on restart", async () => {
		const { file, dir } = await fixture(() => ({}));
		vi.stubEnv("BAMBAO_ANDROID_HOST_FILE", file);
		vi.stubEnv("BAMBAO_ANDROID_BUILD_HOME", dir);
		const startPlugin = async () => {
			const routes = new Map<string, (params?: Record<string, unknown>) => unknown>();
			await computerUse.setup({
				dataDir: dir, settings: {}, extension() {}, onDispose() {}, notifyChanged() {},
				onSessionSettled() {},
				stream: { publish() {}, watchers: () => 0, onWatch() {} },
				rpc: (name: string, run: (params?: Record<string, unknown>) => unknown) => routes.set(name, run), tools: { register() {} },
			} as unknown as PluginContext);
			return routes;
		};
		const routes = await startPlugin();
		expect(await routes.get("android.settings.get")!()).toMatchObject({ agentTools: true, shellBackend: "auto" });
		const outputDir = join(dir, "selected").replaceAll("\\", "/");
		await routes.get("android.settings.set")!({ agentTools: false, shellBackend: "adb", apkOutputDir: outputDir });
		const restarted = await startPlugin();
		expect(await restarted.get("android.settings.get")!()).toEqual({ agentTools: false, shellBackend: "adb", apkOutputDir: outputDir });
	});
});
