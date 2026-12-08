import { androidScreenTopic, type AndroidScreenEvent, type AndroidScreenFrame, type AndroidScreenInput, type AndroidScreenState } from "@bambao/protocol";
import clsx from "clsx";
import { ArrowLeft, Hand, LoaderCircle, Minimize2, Play, Smartphone, Square } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type PointerEvent } from "react";
import { BACK_LAYER, useBackLayer } from "../lib/back.ts";
import { isAndroid, isTauri, loadMode } from "../lib/backend.ts";
import type { BambaoClient } from "../lib/client.ts";
import { defineMessages, useT } from "../lib/i18n.ts";
import { screenPoint } from "../lib/screen-point.ts";
import { pluginActive, useStore } from "../lib/store.ts";
import { Button, Input } from "./ui.tsx";

const PLUGIN = "computer-use";

const M = defineMessages({
	zh: {
		title: "虚拟屏幕", live: "AI 操作中", manual: "手动控制", takingOver: "正在接管…", reconnecting: "正在重新连接…",
		opening: "正在打开应用…", observing: "正在查看画面…", tap: "AI 正在点击", swipe: "AI 正在滑动", key: "AI 正在按键", text: "AI 正在输入",
		waiting: "正在等待画面…", expand: "展开虚拟屏幕", collapse: "收起虚拟屏幕", takeover: "接管", resume: "交还 AI",
		back: "虚拟屏返回", typeText: "输入文字到应用", send: "输入", stop: "停止本轮操作",
	},
	en: {
		title: "Virtual screen", live: "AI operating", manual: "Manual control", takingOver: "Taking control…", reconnecting: "Reconnecting…",
		opening: "Opening app…", observing: "Reading screen…", tap: "AI tapping", swipe: "AI swiping", key: "AI pressing a key", text: "AI typing",
		waiting: "Waiting for video…", expand: "Expand virtual screen", collapse: "Collapse virtual screen", takeover: "Take control", resume: "Hand back to AI",
		back: "Back on virtual screen", typeText: "Type into the app", send: "Type", stop: "Stop this run",
	},
});

function draw(canvas: HTMLCanvasElement | null, frame: ImageBitmap | null): void {
	if (!canvas) return;
	if (!frame) {
		canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
		return;
	}
	if (canvas.width !== frame.width || canvas.height !== frame.height) {
		canvas.width = frame.width;
		canvas.height = frame.height;
	}
	canvas.getContext("2d")?.drawImage(frame, 0, 0);
}

function useLiveScreen(client: BambaoClient, sessionId: string) {
	const [screen, setScreen] = useState<AndroidScreenState | null>(null);
	const [size, setSize] = useState<{ width: number; height: number } | null>(null);
	const thumb = useRef<HTMLCanvasElement | null>(null);
	const preview = useRef<HTMLCanvasElement | null>(null);
	const picture = useRef<ImageBitmap | null>(null);
	const attachThumb = useCallback((canvas: HTMLCanvasElement | null) => { thumb.current = canvas; draw(canvas, picture.current); }, []);
	const attachPreview = useCallback((canvas: HTMLCanvasElement | null) => { preview.current = canvas; draw(canvas, picture.current); }, []);

	useEffect(() => {
		const topic = androidScreenTopic(sessionId);
		let displayId: number | null = null;
		let geometry: typeof size = null;
		let pending: { frame: AndroidScreenFrame; jpeg: Uint8Array } | undefined;
		let unwatch: (() => void) | undefined;
		let decoding = false;
		let generation = 0;
		const resetPicture = () => {
			generation++;
			pending = undefined;
			geometry = null;
			picture.current?.close();
			picture.current = null;
			draw(thumb.current, null);
			draw(preview.current, null);
		};
		const decode = async () => {
			decoding = true;
			while (pending) {
				const { frame, jpeg } = pending;
				const started = generation;
				pending = undefined;
				try {
					const bitmap = await createImageBitmap(new Blob([jpeg as BlobPart], { type: "image/jpeg" }));
					if (started !== generation || displayId !== frame.displayId) { bitmap.close(); continue; }
					picture.current?.close();
					picture.current = bitmap;
					draw(thumb.current, bitmap);
					draw(preview.current, bitmap);
					if (geometry?.width !== frame.width || geometry?.height !== frame.height) {
						geometry = { width: frame.width, height: frame.height };
						setSize(geometry);
					}
				} catch {
					// A damaged frame can be skipped without interrupting the preview.
				}
			}
			decoding = false;
		};
		const off = client.onFrame((event) => {
			if (!unwatch || event.type !== "plugin.event" || event.plugin !== PLUGIN || event.topic !== topic) return;
			const data = event.data as AndroidScreenEvent;
			if (data.type === "state") {
				const next = data.screen?.displayId ?? null;
				if (next !== displayId) {
					resetPicture();
					displayId = next;
					setSize(null);
				}
				setScreen(data.screen);
			} else if (event.binary && data.displayId === displayId) {
				pending = { frame: data, jpeg: event.binary };
				if (!decoding) void decode();
			}
		});
		const watchVisible = () => {
			if (document.visibilityState === "hidden") {
				unwatch?.();
				unwatch = undefined;
				// A new watch replays the current screen and picture, including when the app is still.
				resetPicture();
				setScreen(null);
				setSize(null);
			} else unwatch ??= client.watch(PLUGIN, topic);
		};
		watchVisible();
		document.addEventListener("visibilitychange", watchVisible);
		return () => {
			document.removeEventListener("visibilitychange", watchVisible);
			off();
			unwatch?.();
			resetPicture();
		};
	}, [client, sessionId]);

	return { screen, size, attachThumb, attachPreview };
}

export function AndroidChatScreen() {
	const client = useStore((s) => s.client);
	const connected = useStore((s) => s.conn === "open");
	const sessionId = useStore((s) => s.view === "chat" && s.session?.isStreaming ? s.session.id : undefined);
	const available = useStore((s) => pluginActive(s.plugins, PLUGIN));
	if (!sessionId || !available || !connected || !client?.local || !isTauri() || !isAndroid() || loadMode() === "remote") return null;
	return <LiveScreen key={sessionId} client={client} sessionId={sessionId} />;
}

function LiveScreen({ client, sessionId }: { client: BambaoClient; sessionId: string }) {
	const t = useT(M);
	const id = useId();
	const { screen, size, attachThumb, attachPreview } = useLiveScreen(client, sessionId);
	const [expanded, setExpanded] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [text, setText] = useState("");
	const sending = useRef(false);
	const gesture = useRef<{ pointer: number; x: number; y: number; clientX: number; clientY: number; began: number; displayId: number } | null>(null);
	const manual = screen?.control === "manual";
	const shown = !!screen && screen.control !== "closing";
	useBackLayer(BACK_LAYER.sheet, expanded && shown, () => setExpanded(false));

	useEffect(() => {
		if (!expanded || !shown) return;
		const close = (e: KeyboardEvent) => { if (e.key === "Escape") setExpanded(false); };
		window.addEventListener("keydown", close);
		return () => window.removeEventListener("keydown", close);
	}, [expanded, shown]);

	if (!shown) return null;
	const displayId = screen.displayId;
	const pendingControl = screen.control === "taking-over";
	const status = t(pendingControl ? "takingOver" : screen.reconnecting ? "reconnecting" : manual ? "manual" : screen.activity ?? "live");
	const task = async (run: () => Promise<unknown>) => {
		if (sending.current) return false;
		sending.current = true;
		setBusy(true);
		setError("");
		try {
			await run();
			return true;
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
			return false;
		} finally {
			sending.current = false;
			setBusy(false);
		}
	};
	const call = (method: string, params: Record<string, unknown>) => task(() => client.rpc("plugin.call", { plugin: PLUGIN, method: `android.display.${method}`, params: { sessionId, displayId, ...params } }));
	const control = () => call("control", { action: manual ? "resume" : "takeover" });
	const input = (input: AndroidScreenInput) => call("manualInput", { input });
	const press = (event: PointerEvent<HTMLCanvasElement>) => {
		if (!size || !displayId || !event.isPrimary || event.button !== 0 || pendingControl || sending.current) return;
		const point = screenPoint(event.currentTarget.getBoundingClientRect(), size, event.clientX, event.clientY);
		if (!point) return;
		if (!manual) { void control(); return; }
		event.currentTarget.setPointerCapture(event.pointerId);
		gesture.current = { ...point, pointer: event.pointerId, clientX: event.clientX, clientY: event.clientY, began: performance.now(), displayId };
	};
	const release = (event: PointerEvent<HTMLCanvasElement>) => {
		const start = gesture.current;
		if (!start || event.pointerId !== start.pointer) return;
		gesture.current = null;
		if (!manual || !size || displayId !== start.displayId) return;
		const end = screenPoint(event.currentTarget.getBoundingClientRect(), size, event.clientX, event.clientY, true);
		if (!end) return;
		const dragged = Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 8;
		void input(dragged
			? { action: "swipe", x: start.x, y: start.y, x2: end.x, y2: end.y, durationMs: Math.round(Math.max(100, Math.min(2500, performance.now() - start.began))) }
			: { action: "tap", x: start.x, y: start.y });
	};

	return (
		<div className="relative shrink-0" data-no-drag>
			<button
				type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded} aria-controls={expanded ? id : undefined}
				aria-label={t(expanded ? "collapse" : "expand")} title={status}
				className={clsx("flex h-10 min-w-11 items-center justify-center gap-1.5 rounded-xl border px-1.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ember-400",
					manual ? "border-ember-500/40 bg-ember-500/12 text-ember-400" : "border-ink-700 bg-ink-850 text-ink-100 hover:bg-ink-800")}
			>
				<span className="whitespace-nowrap pl-1">{t(manual ? "manual" : "live")}</span>
				<span className="relative grid h-8 w-5 place-items-center overflow-hidden rounded-sm border hairline bg-ink-950">
					{size ? <canvas ref={attachThumb} className="size-full object-contain" aria-hidden /> : <Smartphone className="size-3 text-ink-400" />}
				</span>
			</button>
			{expanded && (
				<section id={id} aria-label={t("title")} className="absolute right-0 top-full z-40 mt-2 flex w-80 flex-col overflow-y-auto rounded-2xl border border-ink-700 bg-pop shadow-xl"
					style={{ maxWidth: "calc(100vw - var(--safe-left) - var(--safe-right) - 1rem)", maxHeight: "calc(var(--app-h, 100dvh) - var(--safe-top) - 4rem)" }}>
					<div className="flex items-center gap-2 px-3 py-1.5">
						<div className="min-w-0 flex-1">
							<h2 className="text-sm font-semibold text-ink-100">{t("title")}</h2>
							<p className="truncate text-xs text-ink-400" role="status">{status}</p>
						</div>
						<Button variant="danger" className="size-11 p-0" disabled={busy} aria-label={t("stop")} title={t("stop")} onClick={() => void task(() => client.rpc("chat.abort", { sessionId }))}><Square className="size-4" /></Button>
						<Button className="size-11 p-0" aria-label={t("collapse")} title={t("collapse")} onClick={() => setExpanded(false)}><Minimize2 className="size-4" /></Button>
					</div>
					<div className="relative mx-2 min-h-24 shrink-0 overflow-hidden rounded-xl border hairline bg-ink-950" style={{ height: "min(calc(var(--app-h, 100dvh) * .53), 26rem)" }}>
						<canvas ref={attachPreview} aria-label={t("title")} className="size-full touch-none select-none object-contain"
							onPointerDown={press} onPointerUp={release} onPointerCancel={() => { gesture.current = null; }} onLostPointerCapture={() => { gesture.current = null; }} />
						{!size && <span className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-sm text-ink-400"><LoaderCircle className="size-4 animate-spin" />{t("waiting")}</span>}
					</div>
					<div className="flex flex-col gap-2 p-2">
						<div className="flex justify-end">
							<Button variant={manual ? "primary" : "outline"} disabled={busy || !displayId || pendingControl} onClick={() => void control()}>
								{manual ? <Play className="size-4" /> : <Hand className="size-4" />}{t(manual ? "resume" : "takeover")}
							</Button>
						</div>
						{manual && (
							<form className="flex items-center gap-1.5" onSubmit={(event) => {
								event.preventDefault();
								if (text) void input({ action: "text", text }).then((sent) => { if (sent) setText(""); });
							}}>
								<Button className="size-11 shrink-0 p-0" disabled={busy} aria-label={t("back")} title={t("back")} onClick={() => void input({ action: "key", keyCode: 4 })}><ArrowLeft className="size-4" /></Button>
								<Input aria-label={t("typeText")} placeholder={t("typeText")} value={text} maxLength={4096} onChange={(event) => setText(event.target.value)} className="min-w-0" />
								<Button type="submit" className="shrink-0" disabled={busy || !text}>{t("send")}</Button>
							</form>
						)}
						{error && <p className="px-1 text-xs break-words text-rose-400" role="alert">{error}</p>}
					</div>
				</section>
			)}
		</div>
	);
}
