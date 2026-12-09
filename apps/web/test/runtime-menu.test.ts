import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const menu = vi.hoisted(() => ({ state: { runtimes: [
	{ id: "pi", name: "PI", kind: "pi", health: { available: true } },
	{ id: "codex", name: "Codex", kind: "codex", health: { available: false, installable: true, reason: "codex missing" } },
	{ id: "claude-code", name: "Claude Code", kind: "claude-code", health: { available: false, installable: true } },
], draftAgentId: "pi", session: null } }));
vi.mock("../src/lib/backend.ts", () => ({ isAndroid: () => true }));
vi.mock("../src/lib/i18n.ts", () => ({ defineMessages: (messages: unknown) => messages, useT: (messages: { zh: Record<string, string> }) => (key: string) => messages.zh[key] }));
vi.mock("../src/lib/store.ts", () => ({ useStore: (selector: (state: unknown) => unknown) => selector(menu.state), openSettings: vi.fn(), setDraftAgent: vi.fn(), switchRuntime: vi.fn(), selectRuntime: vi.fn(), toast: vi.fn() }));
vi.mock("../src/lib/remotes.ts", () => ({ useSharedGrant: () => null }));
vi.mock("../src/lib/share.ts", () => ({ runtimeLocked: () => false }));
vi.mock("../src/components/AgentIcon.tsx", () => ({ agentIcon: () => null, AgentIcon: () => null }));
vi.mock("../src/components/TitleBar.tsx", () => ({ usePopover: () => ({ open: true, setOpen: vi.fn(), ref: { current: null } }) }));
import { RuntimeMenu } from "../src/components/RuntimeMenu.tsx";

it("offers missing Codex and Claude as installable options on Android without a server requirement", () => {
	const html = renderToStaticMarkup(createElement(RuntimeMenu, { mode: "draft" }));
	const buttons = html.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
	for (const label of ["Codex", "Claude Code"]) {
		const option = buttons.find((button) => button.includes(label));
		expect(option).toBeDefined();
		expect(option).not.toContain("disabled=\"\"");
	}
	expect(html).not.toContain("需连接服务器");
	expect(html).toContain("自动安装并使用");
});
