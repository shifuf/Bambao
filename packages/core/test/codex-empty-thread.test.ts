import { expect, it, vi } from "vitest";
import { CodexSession, type CodexSessionOptions } from "../src/agent/codex/codex-session.ts";

function sessionWithResumeFailure(message: string, history: unknown[] = [], existing = true) {
	const request = vi.fn(async (method: string) => {
		if (method === "thread/resume") throw new Error(message);
		if (method === "thread/start") return { thread: { id: "new-thread" } };
		return {};
	});
	const session = new CodexSession({
		id: "chat", cwd: "/work", threadId: existing ? "empty-thread" : undefined, history,
		model: { provider: "codex", id: "default" },
		init: { permission: { mode: "default", unattended: false } },
		services: { plugins: { collectContextExternal: async () => ({ static: { sections: {}, guidelines: [] } }) } },
	} as unknown as CodexSessionOptions);
	const internal = session as unknown as { server: { request: typeof request }; openThread(): Promise<void> };
	internal.server = { request };
	return { session, internal, request };
}

it("recreates an empty Codex thread whose rollout has not been persisted before a provider switch", async () => {
	const { session, internal, request } = sessionWithResumeFailure("thread/resume: no rollout found for thread id empty-thread", [], false);
	await internal.openThread();
	await internal.openThread();
	expect(request.mock.calls.map(([method]) => method)).toEqual(["thread/start", "thread/resume", "thread/start"]);
	expect(session.nativeId).toBe("new-thread");
});

it("preserves an existing thread when its history has not yet been loaded", async () => {
	const { session, internal, request } = sessionWithResumeFailure("thread/resume: no rollout found for thread id empty-thread");
	await expect(internal.openThread()).rejects.toThrow("no rollout found");
	expect(request).toHaveBeenCalledTimes(1);
	expect(session.nativeId).toBe("empty-thread");
});

it("keeps the resume failure when the conversation already has messages", async () => {
	const { internal, request } = sessionWithResumeFailure("thread/resume: no rollout found for thread id empty-thread", [{ role: "user", content: "keep this history" }]);
	await expect(internal.openThread()).rejects.toThrow("no rollout found");
	expect(request).toHaveBeenCalledTimes(1);
});

it("reports other resume failures without replacing the thread", async () => {
	const { internal, request } = sessionWithResumeFailure("permission denied");
	await expect(internal.openThread()).rejects.toThrow("permission denied");
	expect(request).toHaveBeenCalledTimes(1);
});
