import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { defineMessages, useT } from "../lib/i18n.ts";
import { useStore } from "../lib/store.ts";
import { hasNativeStorageAccess, pickNativeFolder, requestNativeStorageAccess } from "../lib/native.ts";
import { Button, Field, Input, PageHeader, Select, Textarea } from "./ui.tsx";

const M = defineMessages({
	zh: {
		title: "手机调试",
		subtitle: "本机 Root、无线 ADB 和 APK 导出设置",
		chat: "对话工具",
		chatShell: "对话 Shell 后端",
		automatic: "自动",
		check: "检查连接",
		checking: "正在检查…",
		connection: "连接",
		backend: "Shell 后端",
		authorized: "已授权",
		unavailable: "不可用",
		agent: "允许模型调用手机工具",
		storage: "允许访问手机文件",
		storageReady: "已允许访问手机文件",
		adbAddress: "ADB 地址和端口",
		pairAddress: "配对地址和端口",
		pairCode: "配对码",
		pair: "配对",
		connect: "连接",
		disconnect: "断开",
		apps: "应用",
		search: "搜索应用名称或包名",
		system: "显示系统应用",
		systemApp: "系统应用",
		refresh: "刷新列表",
		exportDir: "对话构建的 APK 导出目录",
		choose: "选择目录",
		save: "保存目录",
		saved: "已保存 APK 导出目录",
		shell: "Shell",
		command: "命令",
		run: "执行",
		stop: "停止",
		timeout: "超时（秒）",
		exit: "退出码",
		busy: "处理中…",
		noApps: "没有匹配的应用",
		failed: "操作失败",
		cancelled: "已请求停止",
		rootIdentity: "Root 身份",
		adbDevices: "ADB 设备",
		loading: "正在读取设备状态…",
		timedOut: "命令已超时并停止",
		truncated: "输出已达到大小上限，已截断",
	},
	en: {
		title: "Phone debugging",
		subtitle: "Local Root, wireless ADB and APK export settings",
		chat: "Conversation tools",
		chatShell: "Conversation Shell backend",
		automatic: "Automatic",
		check: "Check connection",
		checking: "Checking…",
		connection: "Connection",
		backend: "Shell backend",
		authorized: "Authorized",
		unavailable: "Unavailable",
		agent: "Allow agents to call phone tools",
		storage: "Allow phone file access",
		storageReady: "Phone file access granted",
		adbAddress: "ADB address and port",
		pairAddress: "Pairing address and port",
		pairCode: "Pairing code",
		pair: "Pair",
		connect: "Connect",
		disconnect: "Disconnect",
		apps: "Applications",
		search: "Search application name or package",
		system: "Show system apps",
		systemApp: "System app",
		refresh: "Refresh list",
		exportDir: "Output folder for APKs built in chat",
		choose: "Choose folder",
		save: "Save folder",
		saved: "APK output folder saved",
		shell: "Shell",
		command: "Command",
		run: "Run",
		stop: "Stop",
		timeout: "Timeout (seconds)",
		exit: "Exit code",
		busy: "Working…",
		noApps: "No matching applications",
		failed: "Operation failed",
		cancelled: "Stop requested",
		rootIdentity: "Root identity",
		adbDevices: "ADB devices",
		loading: "Reading device status…",
		timedOut: "The command timed out and was stopped",
		truncated: "Output reached the size limit and was truncated",
	},
});

interface DeviceStatus {
	root: { available: boolean; authorized: boolean; identity?: string; error?: string };
	adb: { available: boolean; devices?: unknown; stdout?: string; stderr?: string; exitCode?: number; error?: string };
}
interface ChatPhoneSettings {
	agentTools: boolean;
	shellBackend: "auto" | "root" | "adb";
	apkOutputDir: string;
}
interface App {
	packageName: string;
	label: string;
	versionName: string;
	system: boolean;
}
interface ShellResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	timedOut?: boolean;
	truncated?: boolean;
}

async function rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
	const client = useStore.getState().client;
	if (!client) throw new Error("Not connected to the local Android service.");
	return (await client.rpc("plugin.call", { plugin: "computer-use", method: `android.${method}`, params })) as T;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="space-y-3 rounded-xl border hairline p-4">
			<h2 className="text-sm font-semibold text-ink-100">{title}</h2>
			{children}
		</section>
	);
}

export function AndroidDeviceSettings() {
	const t = useT(M);
	const [status, setStatus] = useState<DeviceStatus | null>(null);
	const [chatSettings, setChatSettings] = useState<ChatPhoneSettings | null>(null);
	const [error, setError] = useState("");
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState("");
	const [backend, setBackend] = useState<"root" | "adb">("root");
	const [address, setAddress] = useState("127.0.0.1:");
	const [pairAddress, setPairAddress] = useState("127.0.0.1:");
	const [pairCode, setPairCode] = useState("");
	const [apps, setApps] = useState<App[]>([]);
	const [query, setQuery] = useState("");
	const [system, setSystem] = useState(false);
	const [outputDir, setOutputDir] = useState("");
	const [command, setCommand] = useState("id");
	const [timeout, setTimeoutSeconds] = useState(30);
	const [shellResult, setShellResult] = useState<ShellResult | null>(null);
	const [shellRunning, setShellRunning] = useState(false);
	const shellId = useRef<string | null>(null);
	const shellCancelled = useRef(false);
	const mounted = useRef(true);
	const picker = useRef<AbortController | null>(null);
	const [storage, setStorage] = useState(hasNativeStorageAccess);

	const perform = async (key: string, task: () => Promise<void>) => {
		setBusy(key);
		setError("");
		setMessage("");
		try {
			await task();
		} catch (err) {
			if (mounted.current && !(err instanceof Error && err.name === "AbortError")) setError(err instanceof Error ? err.message : t("failed"));
		} finally {
			if (mounted.current) setBusy("");
		}
	};
	const refreshStatus = async () => {
		const next = await rpc<DeviceStatus>("status");
		if (mounted.current) setStatus(next);
	};
	const refreshChatSettings = async () => {
		const next = await rpc<ChatPhoneSettings>("settings.get");
		if (!mounted.current) return;
		setChatSettings(next);
		setOutputDir(next.apkOutputDir);
	};
	const refreshApps = async () => {
		const result = await rpc<{ apps: App[] }>("apps");
		if (mounted.current) setApps(result.apps);
	};
	const saveChatSettings = async (patch: Partial<ChatPhoneSettings>) => {
		const next = await rpc<ChatPhoneSettings>("settings.set", patch);
		if (!mounted.current) return;
		setChatSettings(next);
		if (patch.apkOutputDir !== undefined) {
			setOutputDir(next.apkOutputDir);
			setMessage(t("saved"));
		}
	};

	useEffect(() => {
		mounted.current = true;
		void perform("status", async () => { await Promise.all([refreshStatus(), refreshChatSettings(), refreshApps()]); });
		const refreshStorage = () => setStorage(hasNativeStorageAccess());
		window.addEventListener("focus", refreshStorage);
		document.addEventListener("visibilitychange", refreshStorage);
		return () => {
			mounted.current = false;
			picker.current?.abort();
			if (shellId.current) void rpc("shell.cancel", { id: shellId.current }).catch(() => undefined);
			window.removeEventListener("focus", refreshStorage);
			document.removeEventListener("visibilitychange", refreshStorage);
		};
	}, []);

	const runShell = async () => {
		const id = crypto.randomUUID();
		shellId.current = id;
		shellCancelled.current = false;
		setShellRunning(true);
		setShellResult(null);
		setError("");
		try {
			const result = await rpc<ShellResult>("shell", { id, command, backend, timeoutMs: timeout * 1000 });
			if (mounted.current) setShellResult(result);
		} catch (err) {
			if (mounted.current) {
				if (shellCancelled.current || (err instanceof Error && err.name === "AbortError")) setMessage(t("cancelled"));
				else setError(err instanceof Error ? err.message : t("failed"));
			}
		} finally {
			shellId.current = null;
			if (mounted.current) setShellRunning(false);
		}
	};
	const chooseOutput = () =>
		perform("folder", async () => {
			picker.current = new AbortController();
			const path = await pickNativeFolder(chatSettings?.apkOutputDir, picker.current.signal);
			if (path && mounted.current) await saveChatSettings({ apkOutputDir: path });
		});
	const visibleApps = apps.filter((app) => (system || !app.system) && `${app.label} ${app.packageName}`.toLowerCase().includes(query.toLowerCase()));

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<PageHeader title={t("title")} subtitle={t("subtitle")} />
			<div className="min-h-0 flex-1 overflow-y-auto p-4 @3xl:p-8">
				<div className="max-w-3xl space-y-5">
					{error && (
						<p role="alert" className="break-words rounded-lg bg-rose-400/10 p-3 text-sm text-rose-400">
							{error}
						</p>
					)}
					{message && (
						<p role="status" className="text-sm text-ink-300">
							{message}
						</p>
					)}
					<Section title={t("chat")}>
						<label className="flex items-center gap-2 text-sm">
							<input
								type="checkbox"
								checked={chatSettings?.agentTools ?? false}
								disabled={!chatSettings || !!busy}
								onChange={(e) => {
									const agentTools = e.target.checked;
									void perform("settings", () => saveChatSettings({ agentTools }));
								}}
							/>
							{t("agent")}
						</label>
						<Field label={t("chatShell")}>
							<Select
								value={chatSettings?.shellBackend ?? "auto"}
								disabled={!chatSettings || !!busy}
								onChange={(e) => {
									const shellBackend = e.target.value as ChatPhoneSettings["shellBackend"];
									void perform("settings", () => saveChatSettings({ shellBackend }));
								}}
							>
								<option value="auto">{t("automatic")}</option>
								<option value="root">Root</option>
								<option value="adb">ADB</option>
							</Select>
						</Field>
						<Field label={t("exportDir")}>
							<Input value={outputDir} disabled={!chatSettings || !!busy} onChange={(e) => setOutputDir(e.target.value)} spellCheck={false} />
						</Field>
						<div className="flex flex-wrap gap-2">
							<Button variant="outline" disabled={!chatSettings || !!busy} onClick={() => void chooseOutput()}>{t("choose")}</Button>
							<Button variant="outline" disabled={!chatSettings || !!busy || !outputDir.trim() || outputDir.trim() === chatSettings.apkOutputDir}
								onClick={() => void perform("settings", () => saveChatSettings({ apkOutputDir: outputDir.trim() }))}>{t("save")}</Button>
						</div>
					</Section>
					<Section title={t("connection")}>
						<Button variant="outline" disabled={!!busy} onClick={() => void perform("status", refreshStatus)}>
							{busy === "status" ? t("checking") : t("check")}
						</Button>
						{!status ? (
							<p className="text-xs text-ink-400">{busy === "status" ? t("loading") : t("unavailable")}</p>
						) : (
							<>
								<p className="break-words text-xs text-ink-300">
									{t("rootIdentity")} · {status.root.authorized ? status.root.identity || t("authorized") : status.root.error || t("unavailable")}
								</p>
								<pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words text-xs text-ink-400">
									{t("adbDevices")} · {status.adb.available ? status.adb.stdout || JSON.stringify(status.adb.devices ?? []) : t("unavailable")}
									{status.adb.stderr ? `\n${status.adb.stderr}` : ""}
									{status.adb.error ? `\n${status.adb.error}` : ""}
								</pre>
							</>
						)}
						{storage ? (
							<p className="text-xs text-ink-400">{t("storageReady")}</p>
						) : (
							<Button
								variant="outline"
								onClick={() =>
									void perform("storage", async () => {
										requestNativeStorageAccess();
									})
								}
							>
								{t("storage")}
							</Button>
						)}
						<div className="grid gap-3 sm:grid-cols-2">
							<Field label={t("pairAddress")}>
								<Input value={pairAddress} onChange={(e) => setPairAddress(e.target.value)} spellCheck={false} />
							</Field>
							<Field label={t("pairCode")}>
								<Input type="password" inputMode="numeric" autoComplete="off" value={pairCode} onChange={(e) => setPairCode(e.target.value)} />
							</Field>
						</div>
						<Button
							variant="outline"
							disabled={!!busy || !pairCode.trim() || !pairAddress.trim()}
							onClick={() =>
								void perform("pair", async () => {
									const code = pairCode;
									setPairCode("");
									const result = await rpc("adb.pair", { address: pairAddress.trim(), code });
									setMessage(JSON.stringify(result));
									await refreshStatus();
								})
							}
						>
							{t("pair")}
						</Button>
						<Field label={t("adbAddress")}>
							<Input value={address} onChange={(e) => setAddress(e.target.value)} spellCheck={false} />
						</Field>
						<div className="flex flex-wrap gap-2">
							{(["connect", "disconnect"] as const).map((action) => (
								<Button
									key={action}
									variant="outline"
									disabled={!!busy || !address.trim()}
									onClick={() =>
										void perform(action, async () => {
											const result = await rpc(`adb.${action}`, { address: address.trim() });
											setMessage(JSON.stringify(result));
											await refreshStatus();
										})
									}
								>
									{t(action)}
								</Button>
							))}
						</div>
					</Section>
					<Section title={t("apps")}>
						<div className="flex gap-2">
							<Input aria-label={t("search")} placeholder={t("search")} value={query} onChange={(e) => setQuery(e.target.value)} />
							<Button variant="outline" disabled={!!busy} onClick={() => void perform("apps", refreshApps)}>
								{t("refresh")}
							</Button>
						</div>
						<label className="flex items-center gap-2 text-xs text-ink-300">
							<input type="checkbox" checked={system} onChange={(e) => setSystem(e.target.checked)} />
							{t("system")}
						</label>
						<div className="max-h-80 divide-y divide-ink-800 overflow-y-auto">
							{visibleApps.map((app) => (
								<div key={app.packageName} className="flex flex-wrap items-center gap-2 py-2">
									<div className="min-w-0 flex-1">
										<p className="text-sm">
											{app.label} <span className="text-xs text-ink-500">{app.versionName}</span>
											{app.system && <span className="ml-2 text-xs text-ink-500">{t("systemApp")}</span>}
										</p>
										<p className="break-all font-mono text-xs text-ink-400">{app.packageName}</p>
									</div>
								</div>
							))}
						</div>
						{apps.length > 0 && visibleApps.length === 0 && <p className="text-xs text-ink-400">{t("noApps")}</p>}
					</Section>
					<Section title={t("shell")}>
						<div className="grid grid-cols-2 gap-3">
							<Field label={t("backend")}>
								<Select value={backend} disabled={shellRunning} onChange={(e) => setBackend(e.target.value as "root" | "adb")}>
									<option value="root">Root</option>
									<option value="adb">ADB</option>
								</Select>
							</Field>
							<Field label={t("timeout")}>
								<Input type="number" min={1} max={300} value={timeout} disabled={shellRunning} onChange={(e) => setTimeoutSeconds(Number(e.target.value))} />
							</Field>
						</div>
						<Field label={t("command")}>
							<Textarea
								className="font-mono"
								value={command}
								onChange={(e) => setCommand(e.target.value)}
								rows={3}
								spellCheck={false}
								disabled={shellRunning}
							/>
						</Field>
						<div className="flex gap-2">
							<Button
								variant="primary"
								disabled={shellRunning || !command.trim() || !Number.isFinite(timeout) || timeout < 1 || timeout > 300}
								onClick={() => void runShell()}
							>
								{shellRunning ? t("busy") : t("run")}
							</Button>
							<Button
								variant="outline"
								disabled={!shellRunning || busy === "cancel"}
								onClick={() =>
									void perform("cancel", async () => {
										shellCancelled.current = true;
										await rpc("shell.cancel", { id: shellId.current });
										setMessage(t("cancelled"));
									})
								}
							>
								{t("stop")}
							</Button>
						</div>
						{shellResult && (
							<div className="space-y-2">
								<p className="text-xs text-ink-400">
									{t("exit")} · {shellResult.exitCode}
								</p>
								{shellResult.timedOut && <p className="text-xs text-rose-400">{t("timedOut")}</p>}
								{shellResult.truncated && <p className="text-xs text-ink-400">{t("truncated")}</p>}
								<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-ink-900 p-3 font-mono text-xs">{shellResult.stdout}</pre>
								{shellResult.stderr && <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs text-rose-400">{shellResult.stderr}</pre>}
							</div>
						)}
					</Section>
				</div>
			</div>
		</div>
	);
}
