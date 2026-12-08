export type AndroidScreenInput =
	| { action: "tap"; x: number; y: number }
	| { action: "swipe"; x: number; y: number; x2: number; y2: number; durationMs: number }
	| { action: "key"; keyCode: number }
	| { action: "text"; text: string };

export type AndroidScreenActivity = "opening" | "observing" | AndroidScreenInput["action"];
export type AndroidScreenControlAction = "takeover" | "resume" | "stop";

export interface AndroidScreenState {
	displayId: number | null;
	control: "agent" | "taking-over" | "manual" | "closing";
	activity: AndroidScreenActivity | null;
	reconnecting: boolean;
}

export type AndroidScreenFrame = { type: "frame"; displayId: number; width: number; height: number; sequence: number };
export type AndroidScreenEvent = { type: "state"; screen: AndroidScreenState | null } | AndroidScreenFrame;

export function androidScreenTopic(sessionId: string): string {
	return `android.screen.${sessionId}`;
}
