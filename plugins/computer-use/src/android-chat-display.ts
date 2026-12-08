import { setTimeout as delay } from "node:timers/promises";
import type { PluginStream } from "@bambao/plugin-sdk";
import { androidScreenTopic, type AndroidScreenActivity, type AndroidScreenFrame, type AndroidScreenState } from "@bambao/protocol";
import type { AndroidDevice, PhoneFrame } from "./android-device.ts";

interface Screen {
	sessionId: string;
	state: AndroidScreenState;
	pending?: Promise<unknown>;
	closing?: Promise<void>;
	needsObservation: boolean;
	latest?: { meta: AndroidScreenFrame; jpeg: Buffer };
}

type AgentAction =
	| { action: "create" | "frame"; dimensions: Record<string, unknown> }
	| { action: "launch"; dimensions: Record<string, unknown>; packageName: string; screenshot?: boolean }
	| { action: "input"; input: Record<string, unknown> }
	| { action: "stop" };

const PREVIEW_INTERVAL_MS = 90;

/** Coordinates the one native secondary display and delivers its live picture to the owning chat. */
export class AndroidChatDisplay {
	private readonly device: AndroidDevice;
	private readonly stream: PluginStream;
	private readonly lifetime: AbortSignal;
	private screen?: Screen;
	private pump?: { screen: Screen; displayId: number; controller: AbortController };

	constructor(device: AndroidDevice, stream: PluginStream, lifetime: AbortSignal) {
		this.device = device;
		this.stream = stream;
		this.lifetime = lifetime;
		stream.onWatch((topic, count) => {
			const screen = this.screen;
			if (!screen || androidScreenTopic(screen.sessionId) !== topic) return;
			if (count > 0) {
				this.publish(screen);
				if (screen.latest) this.publishFrame(topic, screen.latest);
			}
			this.updatePump();
		});
		lifetime.addEventListener("abort", () => this.clear(this.screen), { once: true });
	}

	async run(sessionId: string | undefined, operation: AgentAction, signal: AbortSignal): Promise<unknown> {
		if (!sessionId) throw new Error("Open a conversation to use the virtual screen.");
		await this.screen?.closing;
		signal.throwIfAborted();
		const screen = this.screen;
		const action = operation.action;
		if (screen && screen.state.control !== "agent") {
			throw new Error("The user has control of the virtual screen. Continue after they hand it back.");
		}
		if (screen?.pending) throw new Error("The virtual screen is still finishing its previous operation.");
		if (!screen && action === "stop") return this.device.display("stop", {}, this.lifetime);
		if (!screen || screen.sessionId !== sessionId) {
			if (action === "input" || action === "stop") throw new Error("Open a virtual screen in this conversation first.");
			const replace = !!screen;
			this.clear(screen);
			const next: Screen = {
				sessionId, needsObservation: false,
				state: { displayId: null, control: "agent", activity: "opening", reconnecting: false },
			};
			this.screen = next;
			return this.perform(next, "opening", () => this.agentAction(next, operation, signal, replace));
		}
		if (action === "input" && screen.needsObservation) {
			throw new Error("The user handed back the virtual screen. Request a new phone_display frame before sending input.");
		}
		const activity = action === "input" ? inputAction(operation.input) : action === "frame" ? "observing" : action === "stop" ? null : "opening";
		return this.perform(screen, activity, () => this.agentAction(screen, operation, signal));
	}

	async control(params: Record<string, unknown>): Promise<AndroidScreenState | null> {
		const screen = this.requireScreen(params);
		const action = params.action;
		if (action === "resume") {
			if (screen.state.control !== "manual" || screen.pending) throw new Error("Finish the current manual control action first.");
			screen.state.control = "agent";
			this.publish(screen);
			return { ...screen.state };
		}
		if (action !== "takeover" && action !== "stop") throw new Error("Unknown virtual screen control action.");
		if (screen.state.control === "manual" && action === "takeover") return { ...screen.state };
		if (screen.state.control === "taking-over" || screen.state.control === "closing") throw new Error("The virtual screen is already changing control.");

		if (action === "stop") {
			await this.close(screen);
			return null;
		}
		screen.state.control = "taking-over";
		this.publish(screen);
		// Wait for an issued native gesture before enabling touch. Calls arriving during the handoff are rejected.
		await screen.pending?.catch(() => undefined);
		if (this.screen !== screen || screen.closing) throw new Error("The virtual display closed during the control change.");
		screen.needsObservation = true;
		screen.state.control = "manual";
		this.publish(screen);
		return { ...screen.state };
	}

	async manualInput(params: Record<string, unknown>): Promise<unknown> {
		const screen = this.requireScreen(params);
		if (screen.state.control !== "manual" || screen.pending) throw new Error("Take control of the virtual screen before sending input.");
		if (!params.input || typeof params.input !== "object" || Array.isArray(params.input)) throw new Error("Virtual screen input is required.");
		const input = params.input as Record<string, unknown>;
		return this.perform(screen, inputAction(input), () => this.device.display("input", input, this.lifetime, screen.state.displayId!));
	}

	async finish(sessionId?: string): Promise<void> {
		const screen = this.screen;
		if (screen && (sessionId === undefined || screen.sessionId === sessionId)) await this.close(screen);
	}

	private close(screen: Screen): Promise<void> {
		if (screen.closing) return screen.closing;
		screen.state.control = "closing";
		this.publish(screen);
		this.updatePump();
		return screen.closing = (async () => {
			await screen.pending?.catch(() => undefined);
			if (this.screen !== screen) return;
			try {
				if (screen.state.displayId) await this.device.display("stop", {}, this.lifetime, screen.state.displayId);
			} finally {
				this.clear(screen);
			}
		})();
	}

	private requireScreen(params: Record<string, unknown>): Screen {
		const screen = this.screen;
		if (!screen || screen.sessionId !== params.sessionId) throw new Error("This conversation does not own the virtual screen.");
		if (!screen.state.displayId || screen.state.displayId !== params.displayId) throw new Error("The virtual display changed. Reopen its live preview.");
		return screen;
	}

	private async perform(screen: Screen, activity: AndroidScreenActivity | null, task: () => Promise<unknown>): Promise<unknown> {
		screen.state.activity = activity;
		const pending = task();
		screen.pending = pending;
		this.publish(screen);
		try {
			return await pending;
		} finally {
			screen.pending = undefined;
			screen.state.activity = null;
			if (!screen.state.displayId) this.clear(screen);
			else this.publish(screen);
		}
	}

	private async agentAction(screen: Screen, operation: AgentAction, signal: AbortSignal, replace = false): Promise<unknown> {
		const action = operation.action;
		const currentId = screen.state.displayId ?? undefined;
		if (action === "stop") {
			const result = await this.device.display("stop", {}, this.lifetime, currentId);
			this.clear(screen);
			return result;
		}
		if (action === "input") return this.device.display("input", operation.input, this.lifetime, currentId);

		const native = await this.device.display(replace ? "create" : "ensure", operation.dimensions, this.lifetime) as { displayId: number };
		if (screen.state.displayId !== native.displayId) {
			screen.state.displayId = native.displayId;
			screen.latest = undefined;
			this.publish(screen);
			this.updatePump();
		}
		signal.throwIfAborted();
		if (action === "create") return native;
		if (action === "launch") {
			const launched = await this.device.display("launch", { packageName: operation.packageName }, this.lifetime, native.displayId);
			if (!operation.screenshot) return launched;
		}
		const frame = await this.device.display("frame", {}, signal, native.displayId) as PhoneFrame;
		screen.needsObservation = false;
		return frame;
	}

	private publish(screen: Screen): void {
		if (this.screen !== screen) return;
		const topic = androidScreenTopic(screen.sessionId);
		if (this.stream.watchers(topic)) this.stream.publish(topic, { type: "state", screen: { ...screen.state } });
	}

	private clear(screen: Screen | undefined): void {
		if (!screen || this.screen !== screen) return;
		this.screen = undefined;
		const topic = androidScreenTopic(screen.sessionId);
		if (this.stream.watchers(topic)) this.stream.publish(topic, { type: "state", screen: null });
		this.updatePump();
	}

	private updatePump(): void {
		const screen = this.screen;
		const topic = screen && androidScreenTopic(screen.sessionId);
		const displayId = screen?.state.displayId;
		if (!screen || !topic || !displayId || screen.state.control === "closing" || !this.stream.watchers(topic) || this.lifetime.aborted) {
			this.pump?.controller.abort();
			this.pump = undefined;
			if (screen) screen.latest = undefined;
			return;
		}
		if (this.pump?.screen === screen && this.pump.displayId === displayId) return;
		this.pump?.controller.abort();
		const controller = new AbortController();
		this.pump = { screen, displayId, controller };
		void this.preview(screen, topic, displayId, controller.signal);
	}

	private async preview(screen: Screen, topic: string, displayId: number, signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			const start = performance.now();
			try {
				const frame = await this.device.preview(displayId, screen.latest?.meta.sequence ?? 0, signal);
				if (signal.aborted) return;
				if (!frame.active || frame.displayId !== displayId) {
					// A transport sample from an old worker cannot tear down a newly attached display.
					if (screen.state.displayId === displayId) this.clear(screen);
					return;
				}
				if (screen.state.reconnecting) {
					screen.state.reconnecting = false;
					this.publish(screen);
				}
				if (frame.base64 && frame.sequence && frame.sequence !== screen.latest?.meta.sequence) {
					screen.latest = {
						meta: { type: "frame", displayId, width: frame.width, height: frame.height, sequence: frame.sequence },
						jpeg: Buffer.from(frame.base64, "base64"),
					};
					this.publishFrame(topic, screen.latest);
				}
			} catch {
				if (signal.aborted) return;
				if (!screen.state.reconnecting) {
					screen.state.reconnecting = true;
					this.publish(screen);
				}
			}
			const interval = screen.state.reconnecting ? 700 : PREVIEW_INTERVAL_MS;
			await delay(Math.max(10, interval - (performance.now() - start)), undefined, { signal }).catch(() => undefined);
		}
	}

	private publishFrame(topic: string, frame: NonNullable<Screen["latest"]>): void {
		this.stream.publish(topic, frame.meta, { binary: frame.jpeg, droppable: true });
	}
}

function inputAction(input: Record<string, unknown>): "tap" | "swipe" | "key" | "text" {
	const action = input.action;
	if (action !== "tap" && action !== "swipe" && action !== "key" && action !== "text") throw new Error("Choose tap, swipe, key or text for virtual screen input.");
	return action;
}
