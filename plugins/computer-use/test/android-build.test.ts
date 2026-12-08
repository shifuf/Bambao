import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AndroidApkBuilder, inspectAndroidProject, runBuildCommand } from "../src/android-build.ts";
import type { BuildCommand } from "../src/android-build.ts";

const temporary: string[] = [];
async function project() {
	const cwd = await mkdtemp(join(tmpdir(), "bambao-apk-"));
	temporary.push(cwd);
	await mkdir(join(cwd, "gradle/wrapper"), { recursive: true });
	await writeFile(join(cwd, "gradle/wrapper/gradle-wrapper.properties"), "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.9-bin.zip\n");
	await writeFile(join(cwd, "gradlew"), "#!/bin/sh\n");
	await writeFile(join(cwd, "build.gradle.kts"), 'plugins { id("com.android.application") version "8.7.3" }\n');
	await mkdir(join(cwd, "app"));
	await writeFile(join(cwd, "app/build.gradle.kts"), "android { compileSdk = 35 }\n");
	return cwd;
}

async function environment(cwd: string) {
	const executable = Buffer.alloc(64);
	executable.write("\x7fELF", "binary");
	executable[4] = 2;
	executable[5] = 1;
	executable.writeUInt16LE(183, 18);
	const rootfs = join(cwd, "rootfs");
	for (const file of ["usr/bin/env", "usr/lib/jvm/java-17-openjdk-arm64/bin/java"]) {
		await mkdir(join(rootfs, file, ".."), { recursive: true });
		await writeFile(join(rootfs, file), executable);
	}
	const home = join(cwd, "toolchain");
	for (const file of ["sdk/cmdline-tools/latest/bin/sdkmanager", "sdk/platforms/android-35/android.jar", "sdk/build-tools/35.0.0/lib/apksigner.jar", "native/aapt2"]) {
		await mkdir(join(home, file, ".."), { recursive: true });
		await writeFile(join(home, file), file === "native/aapt2" ? executable : "fixture");
	}
	const proot = join(cwd, "proot");
	const loader = join(cwd, "loader");
	await writeFile(proot, "fixture");
	await writeFile(loader, "fixture");
	return { BAMBAO_ROOTFS: rootfs, BAMBAO_PROOT: proot, PROOT_LOADER: loader, BAMBAO_ANDROID_BUILD_HOME: home };
}

async function recordPackagedOutputs(command: BuildCommand, home: string, paths: string[]) {
	const property = command.args.find((arg) => arg.startsWith("-Dbambao.apkOutputManifest="));
	if (!property) return;
	const manifest = property.slice("-Dbambao.apkOutputManifest=".length).replace("/bambao-build", home);
	await writeFile(manifest, paths.map((path) => JSON.stringify(path)).join("\n"));
}

afterEach(async () => {
	vi.unstubAllGlobals();
	await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Android project build selection", () => {
	it("reads the project's wrapper and SDK and defaults to assembleDebug", async () => {
		const selected = await inspectAndroidProject(await project());
		expect(selected).toMatchObject({ task: "assembleDebug", gradleVersion: "8.9", agpVersion: "8.7.3", compileSdk: 35, javaVersion: 17 });
	});

	it("keeps a module variant task and reads SDK and Java from a version catalog", async () => {
		const cwd = await project();
		await writeFile(join(cwd, "app/build.gradle.kts"), "android { compileSdk = libs.versions.compileSdk.get().toInt() }\nkotlin { jvmToolchain(21) }");
		await writeFile(join(cwd, "gradle/libs.versions.toml"), '[versions]\ncompileSdk = "36"\nagp = "8.9.1"\n');
		expect(await inspectAndroidProject(cwd, ":app:assembleDemoRelease")).toMatchObject({ task: ":app:assembleDemoRelease", compileSdk: 36, javaVersion: 21 });
		await expect(inspectAndroidProject(cwd, "assembleDebug; id")).rejects.toThrow(/task/i);
	});

	it("selects the SDK package for an Android minor API", async () => {
		const cwd = await project();
		await writeFile(join(cwd, "app/build.gradle.kts"), "android { compileSdk { version = release(37) { minorApiLevel = 2 } } }");
		expect(await inspectAndroidProject(cwd)).toMatchObject({ compileSdk: 37, sdkPlatform: "android-37.2", buildToolsVersion: "37.0.0" });
	});

	it("reports the missing matching device runtime before attempting a download", async () => {
		const cwd = await project();
		const result = await new AndroidApkBuilder({ env: { BAMBAO_ANDROID_BUILD_HOME: join(cwd, "tools") }, arch: "x64", platform: "android" }).prepare({ cwd });
		expect(result.status).toBe("failed");
		expect(result.error).toMatch(/arm64/i);
	});

	it("inspects incomplete environments without claiming they are usable", async () => {
		const cwd = await project();
		const result = await new AndroidApkBuilder({ env: { BAMBAO_ANDROID_BUILD_HOME: join(cwd, "tools") }, arch: "arm64", platform: "android" }).inspect({ cwd });
		expect(result.status).toBe("missing");
		expect(result.toolchain?.missing).toEqual(expect.arrayContaining(["proot", "rootfs", "jdk", "aapt2", "sdk"]));
	});

	it("treats a desktop x86_64 resource compiler as missing on an ARM64 phone", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		const aapt2 = join(env.BAMBAO_ANDROID_BUILD_HOME, "native/aapt2");
		const executable = await readFile(aapt2);
		executable.writeUInt16LE(62, 18);
		await writeFile(aapt2, executable);
		const result = await new AndroidApkBuilder({ env, arch: "arm64", platform: "android" }).inspect({ cwd });
		expect(result.status).toBe("missing");
		expect(result.toolchain?.missing).toContain("aapt2");
	});

	it("serializes environment installation across concurrent conversations", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		const java = join(env.BAMBAO_ROOTFS, "usr/lib/jvm/java-17-openjdk-arm64/bin/java");
		const executable = await readFile(java);
		await rm(java);
		let installs = 0;
		const run = async (command: BuildCommand) => {
			if (command.args.some((arg) => arg.includes("apt-get install"))) {
				installs++;
				await new Promise((done) => setTimeout(done, 30));
				await writeFile(java, executable);
			}
			return { exitCode: 0, output: "aarch64\n" };
		};
		const first = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run });
		const second = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run });
		const results = await Promise.all([first.prepare({ cwd }), second.prepare({ cwd })]);
		expect(results.map((result) => result.status)).toEqual(["ready", "ready"]);
		expect(installs).toBe(1);
	});
});

describe("APK build and export", () => {
	it("bootstraps a missing project wrapper JAR using the selected Gradle version checksum", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		const jar = Buffer.from("504b0304677261646c652d77726170706572", "hex");
		const checksum = createHash("sha256").update(jar).digest("hex");
		vi.stubGlobal("fetch", async (url: string) => {
			if (url === "https://services.gradle.org/distributions/gradle-8.9-wrapper.jar.sha256") return new Response(checksum);
			if (url === "https://raw.githubusercontent.com/gradle/gradle/v8.9.0/gradle/wrapper/gradle-wrapper.jar") return new Response(jar);
			throw new Error(`Unexpected download ${url}`);
		});
		const builder = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run: async (command) => {
			await recordPackagedOutputs(command, env.BAMBAO_ANDROID_BUILD_HOME, []);
			return { exitCode: 0, output: "aarch64\n" };
		} });
		await builder.build({ cwd });
		expect(await readFile(join(cwd, "gradle/wrapper/gradle-wrapper.jar"))).toEqual(jar);
	});

	it("executes the wrapper with ARM64 aapt2 override and exports the requested variant", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		let invocation = "";
		const builder = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run: async (command) => {
			const args = command.args.join(" ");
			if (args.includes("org.gradle.wrapper.GradleWrapperMain")) {
				invocation = args;
				for (const variant of ["debug", "release"]) {
					const dir = join(cwd, "app/build/outputs/apk", variant);
					await mkdir(dir, { recursive: true });
					await writeFile(join(dir, `app-${variant}.apk`), Buffer.from("504b030461637475616c2d61706b", "hex"));
					await writeFile(join(dir, "output-metadata.json"), JSON.stringify({ variantName: variant, elements: [{ outputFile: `app-${variant}.apk` }] }));
				}
				await recordPackagedOutputs(command, env.BAMBAO_ANDROID_BUILD_HOME, ["/bambao-project/app/build/outputs/apk/debug/app-debug.apk"]);
			}
			return { exitCode: 0, output: "aapt2 Android Asset Packaging Tool\nopenjdk version 17\naarch64\n" };
		} });
		await writeFile(join(cwd, "gradle/wrapper/gradle-wrapper.jar"), "jar");
		const result = await builder.build({ cwd, task: ":app:assembleDebug", outputDir: join(cwd, "exports") });
		expect(result.status).toBe("success");
		expect(invocation).toContain(":app:assembleDebug");
		expect(invocation).toContain("android.aapt2FromMavenOverride=/bambao-build/native/aapt2");
		expect(invocation).not.toContain("assembleRelease");
		expect(result.apks).toHaveLength(1);
		expect(await readFile(result.apks![0]!.path!)).toEqual(Buffer.from("504b030461637475616c2d61706b", "hex"));
		expect(result.apks![0]!.sha256).toMatch(/^[a-f0-9]{64}$/);
		expect(result.apks[0]?.signing).toBe("project");
	});

	it("exports a verified signed copy of an unsigned Gradle APK", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		const source = join(cwd, "app-release-unsigned.apk");
		const unsigned = Buffer.from("504b0304756e7369676e6564", "hex");
		const signed = Buffer.from("504b03047369676e6564", "hex");
		await writeFile(source, unsigned);
		await writeFile(join(cwd, "gradle/wrapper/gradle-wrapper.jar"), "jar");
		const builder = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run: async (command) => {
			await recordPackagedOutputs(command, env.BAMBAO_ANDROID_BUILD_HOME, ["/bambao-project/app-release-unsigned.apk"]);
			if (command.args.includes("verify-apk-signature")) {
				const staging = command.args.at(-1)!.replace("/bambao-build", env.BAMBAO_ANDROID_BUILD_HOME);
				await writeFile(join(staging, "signed.apk"), signed);
			}
			return { exitCode: 0, output: "aarch64\n" };
		} });
		const result = await builder.build({ cwd, task: "assembleRelease", outputDir: join(cwd, "exports") });
		expect(result.status).toBe("success");
		expect(result.apks[0]).toMatchObject({ sourcePath: source, signing: "bambao_debug", sha256: createHash("sha256").update(signed).digest("hex") });
		expect(await readFile(result.apks[0]!.path!)).toEqual(signed);
		expect(await readFile(source)).toEqual(unsigned);
	});

	it("preserves the original APK and logs when the shared destination cannot be created", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		const source = join(cwd, "app/build/outputs/apk/debug/app-debug.apk");
		await mkdir(join(source, ".."), { recursive: true });
		await writeFile(source, Buffer.from("504b030474657374", "hex"));
		await writeFile(join(cwd, "gradle/wrapper/gradle-wrapper.jar"), "jar");
		const destination = join(cwd, "file-instead-of-directory");
		await writeFile(destination, "blocked");
		const builder = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run: async (command) => {
			await recordPackagedOutputs(command, env.BAMBAO_ANDROID_BUILD_HOME, ["/bambao-project/app/build/outputs/apk/debug/app-debug.apk"]);
			return { exitCode: 0, output: "aarch64\n" };
		} });
		const result = await builder.build({ cwd, outputDir: destination });
		expect(result.status).toBe("failed");
		expect(result.apks?.[0]).toMatchObject({ sourcePath: source, exportError: expect.stringMatching(/directory|ENOTDIR|EEXIST/i) });
		expect(await readFile(source)).toHaveLength(8);
		expect(await readFile(result.logPath!, "utf8")).toContain("export");
	});

	it("uses the phone SDK for an imported project without modifying its local.properties", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		const properties = join(cwd, "local.properties");
		const original = "sdk.dir=C\\:\\\\Android\\\\sdk\ncustom.flag=true\n";
		await writeFile(properties, original);
		await writeFile(join(cwd, "gradle/wrapper/gradle-wrapper.jar"), "jar");
		let overlaid: string | undefined;
		let overlayFile: string | undefined;
		const builder = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run: async (command) => {
			if (command.args.includes("org.gradle.wrapper.GradleWrapperMain")) {
				const binding = command.args.find((arg) => arg.endsWith(":/bambao-project/local.properties!"));
				if (binding) {
					overlayFile = binding.slice(0, -":/bambao-project/local.properties!".length);
					overlaid = await readFile(overlayFile, "utf8");
				}
				return { exitCode: 1, output: "Gradle failed" };
			}
			return { exitCode: 0, output: "aarch64\n" };
		} });
		const result = await builder.build({ cwd });
		expect(result.status).toBe("failed");
		expect(overlaid).toContain(original);
		expect(overlaid?.trimEnd().endsWith("sdk.dir=/bambao-build/sdk")).toBe(true);
		expect(await readFile(properties, "utf8")).toBe(original);
		await expect(readFile(overlayFile!, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("exports flavored APKs selected by Gradle from a customized build directory", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		await writeFile(join(cwd, "gradle/wrapper/gradle-wrapper.jar"), "jar");
		const builder = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run: async (command) => {
			if (command.args.includes("org.gradle.wrapper.GradleWrapperMain")) {
				const sources: string[] = [];
				for (const variant of ["demoDebug", "fullDebug"]) {
					const dir = join(cwd, "custom-output", variant);
					await mkdir(dir, { recursive: true });
					await writeFile(join(dir, `${variant}.apk`), Buffer.from("504b030474657374", "hex"));
					sources.push(`/bambao-project/custom-output/${variant}/${variant}.apk`);
				}
				await recordPackagedOutputs(command, env.BAMBAO_ANDROID_BUILD_HOME, sources);
			}
			return { exitCode: 0, output: "aarch64\n" };
		} });
		const result = await builder.build({ cwd, outputDir: join(cwd, "exports") });
		expect(result.status).toBe("success");
		expect(result.apks.map((apk) => apk.sourcePath)).toEqual([
			join(cwd, "custom-output/demoDebug/demoDebug.apk"), join(cwd, "custom-output/fullDebug/fullDebug.apk"),
		]);
	});

	it("does not report a stale APK when the selected task graph packaged no app", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		const source = join(cwd, "app/build/outputs/apk/debug/app-debug.apk");
		await mkdir(join(source, ".."), { recursive: true });
		await writeFile(source, Buffer.from("504b030474657374", "hex"));
		await writeFile(join(cwd, "gradle/wrapper/gradle-wrapper.jar"), "jar");
		const builder = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run: async (command) => {
			await recordPackagedOutputs(command, env.BAMBAO_ANDROID_BUILD_HOME, []);
			return { exitCode: 0, output: "aarch64\n" };
		} });
		const result = await builder.build({ cwd, outputDir: join(cwd, "exports") });
		expect(result.status).toBe("failed");
		expect(result.apks).toEqual([]);
		expect(result.error).toMatch(/APK/);
	});

	it("bounds captured output from a successful real subprocess", async () => {
		const result = await runBuildCommand({ file: process.execPath, args: ["-e", "console.log('x'.repeat(10000))"], maxOutputBytes: 1024 });
		expect(result.exitCode).toBe(0);
		expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(1024);
	});

	it("does not export an existing APK for a help task", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		const source = join(cwd, "app/build/outputs/apk/debug/app-debug.apk");
		await mkdir(join(source, ".."), { recursive: true });
		await writeFile(source, Buffer.from("504b030474657374", "hex"));
		await writeFile(join(cwd, "gradle/wrapper/gradle-wrapper.jar"), "jar");
		const builder = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run: async () => ({ exitCode: 0, output: "aarch64\n" }) });
		const result = await builder.build({ cwd, task: "help", outputDir: join(cwd, "exports") });
		expect(result.status).toBe("failed");
		expect(result.apks).toEqual([]);
		expect(result.error).toMatch(/APK/);
	});

	it("cancels a running command and keeps streamed logs bounded", async () => {
		const controller = new AbortController();
		const promise = runBuildCommand({ file: process.execPath, args: ["-e", "console.log('started'); setInterval(()=>console.log('x'.repeat(2000)),10)"], signal: controller.signal, timeoutMs: 5000, maxOutputBytes: 1024, onOutput: () => controller.abort() });
		await expect(promise).rejects.toThrow(/cancel/i);
	}, 10_000);

	it("reports build timeout as failure and preserves the log", async () => {
		const cwd = await project();
		const env = await environment(cwd);
		const builder = new AndroidApkBuilder({ env, arch: "arm64", platform: "android", run: (command) => new Promise((_done, reject) => {
			command.signal!.addEventListener("abort", () => reject(new Error("Android build cancelled")), { once: true });
		}) });
		const result = await builder.build({ cwd, timeoutMs: 50 });
		expect(result.status).toBe("failed");
		expect(result.error).toMatch(/timed out/);
		expect(await readFile(result.logPath!, "utf8")).toContain("timed out");
	});

	it("refuses to start a pre-cancelled build", async () => {
		const cwd = await project();
		const controller = new AbortController();
		controller.abort();
		const result = await new AndroidApkBuilder({ env: {}, arch: "arm64", platform: "android" }).build({ cwd, signal: controller.signal });
		expect(result.status).toBe("cancelled");
	});
});
