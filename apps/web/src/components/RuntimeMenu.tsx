import clsx from "clsx";
import { Check, ChevronDown, LoaderCircle } from "lucide-react";
import { useLayoutEffect, useState } from "react";
import type { RuntimeInfo, RuntimeKind } from "@bambao/protocol";
import { defineMessages, useT } from "../lib/i18n.ts";
import { openSettings, selectRuntime, toast, useStore } from "../lib/store.ts";
import { useSharedGrant } from "../lib/remotes.ts";
import { runtimeLocked } from "../lib/share.ts";
import { AgentIcon, agentIcon } from "./AgentIcon.tsx";
import { usePopover } from "./TitleBar.tsx";

const M = defineMessages({
	zh: {
		title: "Agent",
		hintDraft: "选择由哪个 Agent 干活，模型在旁边的选择器里选。开始后仍可随时切换",
		hintSession: "切换后在当前会话里继续，已有记录会带过去",
		busy: "回复结束后才能切换",
		builtin: "内置，使用「网关」里配置的模型",
		unavailable: "不可用",
		install: "自动安装并使用",
		installing: "正在准备环境并安装…",
		manage: "管理 Agent…",
	},
	en: {
		title: "Agent",
		hintDraft: "Pick which agent does the work; choose the model in the picker next to it. You can switch any time after starting",
		hintSession: "Switching continues in this chat; the transcript so far carries over",
		busy: "Wait for the reply to finish",
		builtin: "Built in; uses the models set up under Gateways",
		unavailable: "Unavailable",
		install: "Install automatically and use",
		installing: "Preparing environment and installing…",
		manage: "Manage agents…",
	},
});

const TINT: Record<RuntimeKind, string> = {
	pi: "bg-ember-500/15 text-ember-300",
	"claude-code": "bg-amber-500/15 text-amber-300",
	codex: "bg-sky-500/15 text-sky-300",
	opencode: "bg-emerald-500/15 text-emerald-300",
	acp: "bg-violet-500/15 text-violet-300",
};
const GLYPH: Record<RuntimeKind, string> = { pi: "PI", "claude-code": "CC", codex: "Cx", opencode: "OC", acp: "AC" };
/** ACP agents are many: their mark comes from the agent's name (Qwen Code -> Qw, Goose -> Go). */
function glyphOf(kind: RuntimeKind, name?: string): string {
	if (kind !== "acp" || !name) return GLYPH[kind];
	const letters = name.replace(/[^A-Za-z0-9]/g, "");
	return letters ? `${letters[0]!.toUpperCase()}${(letters[1] ?? "").toLowerCase()}` : GLYPH.acp;
}

function Mark({ id, kind, name, dim, small }: { id?: string; kind: RuntimeKind; name?: string; dim?: boolean; small?: boolean }) {
	const icon = agentIcon(id, kind);
	if (icon)
		return (
			<span className={clsx("flex shrink-0 items-center justify-center", small ? "size-4" : "size-7 rounded-lg bg-ink-800", dim ? "text-ink-500" : "text-ink-100")}>
				<AgentIcon icon={icon} dim={dim} className={small ? "size-4" : "size-4.5"} />
			</span>
		);
	return (
		<span
			className={clsx(
				"flex shrink-0 items-center justify-center font-mono font-semibold",
				small ? "size-4 rounded text-xs" : "size-7 rounded-lg text-xs",
				dim ? "bg-ink-800 text-ink-500" : TINT[kind],
			)}
		>
			{glyphOf(kind, name)}
		</span>
	);
}

/**
 * Chooser of the agent that drives a chat. On the new-chat page it sets the draft; in an open chat it continues
 * the conversation with another agent. Models are picked in the model picker, which lists what the agent can use.
 */
/** The agent a new chat (draft) or the open session runs on; undefined until the runtimes list has loaded. */
export function useSelectedRuntime(mode: "draft" | "session"): RuntimeInfo | undefined {
	const agents = useStore((s) => s.runtimes);
	const draftAgentId = useStore((s) => s.draftAgentId);
	const agent = useStore((s) => s.session?.agent);
	const runtime = useStore((s) => s.session?.runtime ?? "pi");
	const selectedId = mode === "draft" ? draftAgentId : (agent ?? runtime);
	return agents.find((a) => a.id === selectedId) ?? agents.find((a) => a.kind === runtime);
}

/** `footer`: the picker sits in the composer row, whose buttons carry no chevron. */
export function RuntimeMenu({ mode, footer = false }: { mode: "draft" | "session"; footer?: boolean }) {
	const t = useT(M);
	const agents = useStore((s) => s.runtimes);
	const streaming = useStore((s) => s.session?.isStreaming ?? false);
	const { open, setOpen, ref } = usePopover();
	const [installing, setInstalling] = useState<string | null>(null);
	const [placement, setPlacement] = useState({ above: true, maxHeight: undefined as number | undefined });
	useLayoutEffect(() => {
		const anchor = ref?.current;
		if (!open || !anchor) return;
		const measure = () => {
			const rect = anchor.getBoundingClientRect();
			const above = Math.max(0, rect.top - 20);
			const below = Math.max(0, window.innerHeight - rect.bottom - 20);
			setPlacement({ above: above >= below, maxHeight: Math.min(window.innerHeight * 0.7, Math.max(above, below)) });
		};
		measure();
		window.addEventListener("resize", measure);
		return () => window.removeEventListener("resize", measure);
	}, [open, ref]);

	const selected = useSelectedRuntime(mode);
	// A guest below operate on a workspace share cannot move the chat to another agent.
	const locked = runtimeLocked(useSharedGrant(useStore((s) => s.session?.id)));
	const busy = !!installing || (mode === "session" && (streaming || locked));
	if (agents.length === 0) return null;

	const choose = async (info: RuntimeInfo) => {
		if (busy || (!info.health.available && !info.health.installable) || (info.health.available && info.id === selected?.id)) return;
		setInstalling(info.id);
		try {
			await selectRuntime(info, mode);
			setOpen(false);
		} catch (err) {
			toast(err instanceof Error ? err.message : String(err), "error");
		} finally {
			setInstalling(null);
		}
	};

	return (
		<div ref={ref} className="relative">
			<button
				type="button"
				onClick={() => setOpen(!open)}
				className="flex max-w-28 items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-ink-300 sm:max-w-48 transition-colors hover:bg-ink-800 hover:text-ink-100"
				title={`${t("title")} · ${mode === "draft" ? t("hintDraft") : t("hintSession")}`}
			>
				<Mark id={selected?.id} kind={selected?.kind ?? "pi"} name={selected?.name} small />
				<span className="hidden min-w-0 truncate sm:inline">{selected?.name ?? "PI"}</span>
				{!footer && <ChevronDown className="size-3 shrink-0 opacity-60" />}
			</button>
			{open && (
				<div style={{ maxHeight: placement.maxHeight }} className={clsx("absolute right-0 z-40 max-h-[70vh] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto md:left-0 md:right-auto md:w-80 animate-rise rounded-xl border border-ink-700 bg-pop sheen", placement.above ? "bottom-full mb-2" : "top-full mt-2")}>
					<div className="px-3.5 pt-3 pb-2">
						<div className="text-sm font-medium text-ink-100">{t("title")}</div>
						<div className="mt-0.5 text-xs text-ink-500">{installing ? t("installing") : busy ? t("busy") : mode === "draft" ? t("hintDraft") : t("hintSession")}</div>
					</div>
					<div className="px-1.5 pb-1.5">
						{agents.map((a) => {
							const ok = a.health.available;
							const selectable = ok || a.health.installable === true;
							const on = a.id === selected?.id;
							const reason = installing === a.id ? t("installing") : ok ? "" : a.health.installable ? t("install") : a.health.reason ?? t("unavailable");
							return (
								<button
									key={a.id}
									type="button"
									disabled={!selectable || busy}
									onClick={() => void choose(a)}
									className={clsx(
										"flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors disabled:cursor-not-allowed",
										on ? "bg-ember-500/10" : "enabled:hover:bg-ink-800",
										(!selectable || busy) && !on && "opacity-60",
									)}
								>
									<Mark id={a.id} kind={a.kind} name={a.name} dim={!ok} />
									<span className="min-w-0 flex-1">
										<span className="flex items-baseline gap-1.5">
											<span className={clsx("truncate text-sm font-medium", on ? "text-ember-200" : ok ? "text-ink-100" : "text-ink-500")}>{a.name}</span>
											{a.health.version && <span className="font-mono text-xs text-ink-500">{a.health.version}</span>}
										</span>
										{reason ? (
											<span className="block truncate text-xs text-ink-500" title={reason}>
												{reason}
											</span>
										) : a.kind === "pi" ? (
											<span className="block text-xs text-ink-500">{t("builtin")}</span>
										) : null}
									</span>
									{installing === a.id ? <LoaderCircle className="size-4 shrink-0 animate-spin text-ember-300" /> : on && <Check className="size-4 shrink-0 text-ember-300" />}
								</button>
							);
						})}
					</div>
					<button
						type="button"
						onClick={() => {
							setOpen(false);
							openSettings("agents");
						}}
						className="w-full border-t hairline px-3.5 py-2 text-left text-xs text-ink-400 hover:bg-ink-800 hover:text-ink-200"
					>
						{t("manage")}
					</button>
				</div>
			)}
		</div>
	);
}
