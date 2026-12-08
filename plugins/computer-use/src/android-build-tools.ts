import { Type } from "typebox";
import { resolve } from "node:path";
import type { PluginContext } from "@bambao/plugin-sdk";
import { AndroidApkBuilder } from "./android-build.ts";
import { isApkOutputDir } from "./android-device.ts";

/** The build environment belongs to the phone and is shared by its conversations. */
export function registerAndroidBuildTools(ctx: PluginContext, settings: { ready: Promise<void>; outputDir: () => string }): void {
	if (!process.env.BAMBAO_ANDROID_BUILD_HOME) return;
	const builder = new AndroidApkBuilder();
	ctx.tools.register({
		name: "android_apk_build",
		label: "构建 Android APK",
		description:
			"Build a new Android app from source on this phone and export its APK to a system folder. " +
			"Use inspect to examine a Gradle Android project and its toolchain. Use prepare to download missing ARM64 build dependencies. " +
			"Use build to prepare missing dependencies, execute the project's Gradle wrapper, verify APK signatures, and export to shared storage. Unsigned APKs get a device-local debug signature. " +
			"The current conversation workspace and the saved APK output directory are used by default. The default task is assembleDebug. " +
			"Create or edit the project source using the normal file tools before invoking this tool. Read build errors and repair the project before retrying.",
		promptGuidelines: ["Use android_apk_build for APKs produced from the conversation's project. The build action prepares missing dependencies, compiles and exports the signed APKs. Report the exported file paths in the conversation."],
		parameters: Type.Object({
			action: Type.Union([Type.Literal("inspect"), Type.Literal("prepare"), Type.Literal("build")]),
			cwd: Type.Optional(Type.String({ description: "Android project path on the phone. Omit to use the current conversation workspace" })),
			task: Type.Optional(Type.String({ description: "Gradle task, for example assembleDebug or :app:assembleRelease" })),
			outputDir: Type.Optional(Type.String({ description: "Absolute shared-storage directory for this build. Omit to use the saved APK output directory" })),
			timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: 7_200_000 })),
		}),
		async execute(_id, params, signal, update, context) {
			const action: unknown = params.action;
			if (action !== "inspect" && action !== "prepare" && action !== "build") throw new Error("Unknown Android build action");
			if (params.outputDir !== undefined && !isApkOutputDir(params.outputDir)) throw new Error("Choose an absolute APK export directory on this device.");
			await settings.ready;
			const options = {
				cwd: resolve(context.cwd, typeof params.cwd === "string" ? params.cwd.trim() : ""),
				task: params.task,
				outputDir: params.outputDir?.trim() ?? settings.outputDir(),
				timeoutMs: params.timeoutMs,
				signal,
				onProgress: (message: string) => update?.({ content: [{ type: "text", text: message }], details: {} }),
			};
			const result = await builder[action](options);
			return {
				content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
				details: {},
				isError: result.status === "failed" || result.status === "cancelled",
			};
		},
	});
}
