/** Local Android builds. Android ELF tools run in the app's ARM64 Ubuntu PRoot guest. */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, createReadStream, writeFileSync } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";

export interface AndroidBuildRequest {
	cwd: string;
	task?: string;
	outputDir?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}

export interface AndroidProject {
	cwd: string;
	task: string;
	gradleVersion?: string;
	agpVersion?: string;
	compileSdk: number;
	sdkPlatform: string;
	buildToolsVersion: string;
	javaVersion: number;
	warnings: string[];
}

export interface AndroidToolchain {
	architecture: string;
	rootfs: string;
	home: string;
	javaHome: string;
	sdk: string;
	aapt2: string;
	missing: string[];
}

export interface AndroidApk {
	sourcePath: string;
	path?: string;
	size: number;
	sha256: string;
	signing?: "project" | "bambao_debug";
	exportError?: string;
}

export interface AndroidBuildResult {
	status: "ready" | "missing" | "success" | "failed" | "cancelled";
	project?: AndroidProject;
	toolchain?: AndroidToolchain;
	apks: AndroidApk[];
	logs: string;
	logPath?: string;
	error?: string;
}

export interface BuildCommand {
	file: string;
	args: string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeoutMs?: number;
	maxOutputBytes?: number;
	onOutput?: (text: string) => void;
}

export interface BuildCommandResult { exitCode: number; output: string }

export interface AndroidApkBuilderOptions {
	env?: NodeJS.ProcessEnv;
	arch?: string;
	platform?: string;
	run?: (command: BuildCommand) => Promise<BuildCommandResult>;
}

export const DEFAULT_ANDROID_APK_OUTPUT = "/storage/emulated/0/Download/Bambao";
const LOG_LIMIT = 64 * 1024;
const LOG_FILE_LIMIT = 8 * 1024 * 1024;
// Same pinned Ubuntu base as apps/desktop/src-tauri/runtimes.json.
const ROOTFS_URLS = [
	"https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/ubuntu-base-24.04.5-base-arm64.tar.gz",
	"https://mirrors.tuna.tsinghua.edu.cn/ubuntu-cdimage/ubuntu-base/releases/24.04/release/ubuntu-base-24.04.5-base-arm64.tar.gz",
];
const ROOTFS_SHA256 = "a91d5a93010193712d346d761372b7c9db6dfcf093893161c64ca107f05914f2";
// Hard links in this pinned archive need copies on Android's app filesystem.
const ROOTFS_HARD_LINKS = [
	["usr/bin/perl", "usr/bin/perl5.38.2"],
	["usr/bin/gunzip", "usr/bin/uncompress"],
] as const;
// Statically linked aarch64 Linux ELF, not the desktop x86_64 Maven aapt2.
// The publisher's GitHub release API supplies this SHA-256 digest.
const NATIVE_URL = "https://github.com/lzhiyong/android-sdk-tools/releases/download/37.0.0/android-sdk-tools-static-aarch64.zip";
const NATIVE_SHA256 = "f6a4783f86e4edb164df6e5444681f817039f5a75f626299e55904e82795e234";
const locks = new Map<string, Promise<void>>();

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function cancelled(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Android build cancelled");
}
async function exists(path: string): Promise<boolean> {
	try { await access(path); return true; } catch { return false; }
}
async function isArm64Elf(path: string): Promise<boolean> {
	try {
		const file = await open(path, "r");
		const header = Buffer.alloc(20);
		try { await file.read(header, 0, header.length, 0); } finally { await file.close(); }
		return header.toString("hex", 0, 4) === "7f454c46" && header[4] === 2 && header[5] === 1 && header.readUInt16LE(18) === 183;
	} catch { return false; }
}
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
function tail(text: string, limit = LOG_LIMIT): string {
	const data = Buffer.from(text);
	return data.length <= limit ? text : data.subarray(data.length - limit).toString("utf8");
}

/** Terminates the process group on Android/Linux so Gradle descendants cannot outlive cancellation. */
export function runBuildCommand(command: BuildCommand): Promise<BuildCommandResult> {
	return new Promise((resolveCommand, reject) => {
		try { cancelled(command.signal); } catch (error) { reject(error); return; }
		const detached = process.platform !== "win32";
		const child = spawn(command.file, command.args, { cwd: command.cwd, env: command.env, detached, stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		let failure: Error | undefined;
		let forceTimer: ReturnType<typeof setTimeout> | undefined;
		const terminate = (error: Error) => {
			if (failure) return;
			failure = error;
			const kill = (signal: NodeJS.Signals) => {
				try {
					if (detached && child.pid) process.kill(-child.pid, signal);
					else child.kill(signal);
				} catch { /* Already exited. */ }
			};
			kill("SIGTERM");
			forceTimer = setTimeout(() => kill("SIGKILL"), 500);
			forceTimer.unref();
		};
		const abort = () => terminate(new Error("Android build cancelled"));
		command.signal?.addEventListener("abort", abort, { once: true });
		const timer = setTimeout(() => terminate(new Error(`Android build timed out after ${command.timeoutMs ?? 1_200_000}ms`)), command.timeoutMs ?? 1_200_000);
		timer.unref();
		const cleanup = () => {
			clearTimeout(timer);
			// Keep the final group kill scheduled after cancellation, even if PRoot exits first.
			command.signal?.removeEventListener("abort", abort);
		};
		const consume = (data: Buffer) => {
			const text = data.toString("utf8");
			output = tail(output + text, command.maxOutputBytes ?? LOG_LIMIT);
			try { command.onOutput?.(text); } catch { /* A UI listener cannot strand a running build. */ }
		};
		child.stdout.on("data", consume);
		child.stderr.on("data", consume);
		child.once("error", (error) => { cleanup(); reject(error); });
		child.once("close", (code) => {
			cleanup();
			if (failure) reject(failure);
			else resolveCommand({ exitCode: code ?? 1, output });
		});
		if (command.signal?.aborted) abort();
	});
}

async function sourceFiles(directory: string, depth = 0): Promise<string[]> {
	if (depth > 5) return [];
	const files: string[] = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		if (entry.isDirectory() && !["node_modules", "build", ".gradle", ".git", ".idea", "rootfs"].includes(entry.name)) files.push(...await sourceFiles(join(directory, entry.name), depth + 1));
		else if (entry.isFile() && /^(?:build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.properties|libs\.versions\.toml)$/.test(entry.name)) files.push(join(directory, entry.name));
	}
	return files;
}

export async function inspectAndroidProject(cwd: string, task = "assembleDebug"): Promise<AndroidProject> {
	if (!/^(?::?[A-Za-z_][\w.-]*)(?::[A-Za-z_][\w.-]*)*$/.test(task)) throw new Error("Gradle task must be one task name such as assembleDebug or :app:assembleRelease");
	const absolute = resolve(cwd);
	const sources = await sourceFiles(absolute);
	if (!sources.some((file) => /build\.gradle(?:\.kts)?$/.test(file))) throw new Error(`No Android Gradle project found in ${absolute}`);
	const text = (await Promise.all(sources.map(async (file) => {
		const info = await stat(file);
		if (info.size > 2 * 1024 * 1024) throw new Error(`Build configuration too large to inspect: ${file}`);
		return readFile(file, "utf8");
	}))).join("\n");
	const sdkMatches = [
		...text.matchAll(/\bcompileSdk(?:Version)?\s*(?:=|\()?\s*["']?(?:android-)?(\d+)(?:\.(\d+))?/g),
		...text.matchAll(/\bcompileSdk\s*\{\s*version\s*=\s*release\(\s*(\d+)\s*\)\s*(?:\{\s*minorApiLevel\s*=\s*(\d+))?/g),
	];
	const compileSdk = Math.max(0, ...sdkMatches.map((match) => Number(match[1]))) || 35;
	const minor = Math.max(0, ...sdkMatches.filter((match) => Number(match[1]) === compileSdk).map((match) => Number(match[2] ?? 0)));
	const sdkPlatform = minor || compileSdk >= 37 ? `android-${compileSdk}.${minor}` : `android-${compileSdk}`;
	const agpVersion = text.match(/com\.android\.tools\.build:gradle:([\d.]+)/)?.[1]
		?? text.match(/com\.android\.(?:application|library)["']\)?\s+version\s*[=(]?\s*["']([\d.]+)/)?.[1]
		?? text.match(/\bagp\s*=\s*["']([\d.]+)/)?.[1];
	const javaMatches = [...text.matchAll(/(?:jvmToolchain|JavaLanguageVersion\.of)\s*\(\s*(\d+)|JavaVersion\.VERSION_(\d+)|jvmTarget\s*=\s*["'](\d+)/g)];
	const javaVersion = Math.max(17, ...javaMatches.map((match) => Number(match[1] ?? match[2] ?? match[3])));
	if (![17, 21].includes(javaVersion)) throw new Error(`Project requires Java ${javaVersion}. Automatic on-device preparation supports JDK 17 and 21`);
	const wrapper = join(absolute, "gradle/wrapper/gradle-wrapper.properties");
	if (!await exists(wrapper)) throw new Error("Missing gradle/wrapper/gradle-wrapper.properties. Generate or restore the project's Gradle wrapper before building");
	const properties = await readFile(wrapper, "utf8");
	const gradleVersion = properties.match(/gradle-([\d.]+)-(?:bin|all)\.zip/)?.[1];
	if (gradleVersion) {
		const [major = 0, minor = 0] = gradleVersion.split(".").map(Number);
		if (major < 7 || (major === 7 && minor < 3)) throw new Error(`Gradle ${gradleVersion} cannot run on JDK 17. Update the project wrapper to Gradle 7.3 or later with its compatible Android Gradle Plugin`);
		if (javaVersion === 21 && (major < 8 || (major === 8 && minor < 5))) throw new Error(`Gradle ${gradleVersion} cannot run on JDK 21. This project requires Gradle 8.5 or later`);
	}
	const warnings: string[] = [];
	if (!sdkMatches.length) warnings.push("compileSdk is computed by project logic. Preparing android-35 initially; build errors report any additional platform requirement");
	if (/externalNativeBuild|\bndkVersion\b|\bcmake\s*\{/.test(text)) warnings.push("Project uses native compilation. Google's desktop NDK host tools require a separate ARM64-compatible toolchain");
	const buildToolsVersion = text.match(/buildToolsVersion\s*(?:=|\()?\s*["']([\d.]+)/)?.[1] ?? `${Math.max(35, compileSdk)}.0.0`;
	return { cwd: absolute, task, gradleVersion, agpVersion, compileSdk, sdkPlatform, buildToolsVersion, javaVersion, warnings };
}

interface BuildContext {
	request: AndroidBuildRequest;
	signal: AbortSignal;
	logPath: string;
	logs: string;
	written: number;
	log: (stage: string, text: string) => void;
}

async function digestFile(file: string, algorithm = "sha256"): Promise<string> {
	const hash = createHash(algorithm);
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest("hex");
}

async function serialized<T>(key: string, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
	const previous = locks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((done) => { release = done; });
	const queue = previous.catch(() => {}).then(() => current);
	locks.set(key, queue);
	try {
		await new Promise<void>((done, reject) => {
			const abort = () => reject(new Error("Android build cancelled while waiting for toolchain installation"));
			signal.addEventListener("abort", abort, { once: true });
			previous.catch(() => {}).then(() => { signal.removeEventListener("abort", abort); done(); });
			if (signal.aborted) abort();
		});
		cancelled(signal);
		return await operation();
	} finally {
		release();
		if (locks.get(key) === queue) void queue.then(() => { if (locks.get(key) === queue) locks.delete(key); });
	}
}

export class AndroidApkBuilder {
	private readonly env: NodeJS.ProcessEnv;
	private readonly arch: string;
	private readonly platform: string;
	private readonly run: (command: BuildCommand) => Promise<BuildCommandResult>;
	private readonly home: string;
	private readonly rootfs: string;

	constructor(options: AndroidApkBuilderOptions = {}) {
		this.env = { ...(options.env ?? process.env) };
		this.arch = options.arch ?? process.arch;
		this.platform = options.platform ?? process.platform;
		this.run = options.run ?? runBuildCommand;
		this.home = resolve(this.env.BAMBAO_ANDROID_BUILD_HOME ?? join(homedir(), ".bambao/android-build"));
		this.rootfs = resolve(this.env.BAMBAO_ROOTFS ?? join(this.home, "rootfs"));
		this.env.PROOT_TMP_DIR ??= join(this.home, "tmp");
	}

	inspect(request: AndroidBuildRequest): Promise<AndroidBuildResult> { return this.execute("inspect", request); }
	prepare(request: AndroidBuildRequest): Promise<AndroidBuildResult> { return this.execute("prepare", request); }
	build(request: AndroidBuildRequest): Promise<AndroidBuildResult> { return this.execute("build", request); }

	private async context(request: AndroidBuildRequest): Promise<BuildContext> {
		if (request.timeoutMs !== undefined && (!Number.isFinite(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 7_200_000)) throw new Error("timeoutMs must be between 1 and 7200000");
		const signal = AbortSignal.any([...(request.signal ? [request.signal] : []), AbortSignal.timeout(request.timeoutMs ?? 1_200_000)]);
		cancelled(signal);
		await mkdir(join(this.home, "logs"), { recursive: true });
		let lastProcessUpdate = 0;
		const context: BuildContext = {
			request, signal, logPath: join(this.home, "logs", `${Date.now()}-${randomUUID()}.log`), logs: "", written: 0,
			log: (stage, text) => {
				const line = `[${stage}] ${text}\n`;
				context.logs = tail(context.logs + line);
				if (context.written >= LOG_FILE_LIMIT) {
					const marker = "[log] Earlier output was truncated to keep this log bounded\n";
					writeFileSync(context.logPath, marker);
					context.written = Buffer.byteLength(marker);
				}
				if (context.written < LOG_FILE_LIMIT) {
					const data = Buffer.from(line).subarray(0, LOG_FILE_LIMIT - context.written);
					appendFileSync(context.logPath, data);
					context.written += data.length;
				}
				if (stage !== "process" || Date.now() - lastProcessUpdate >= 250) {
					if (stage === "process") lastProcessUpdate = Date.now();
					try { request.onProgress?.(`[${stage}] ${tail(text, 4096)}`); } catch { /* Tool UI may disconnect during a build. */ }
				}
			},
		};
		await writeFile(context.logPath, "", { mode: 0o600 });
		return context;
	}

	private async execute(action: "inspect" | "prepare" | "build", request: AndroidBuildRequest): Promise<AndroidBuildResult> {
		let context: BuildContext | undefined;
		const result: AndroidBuildResult = { status: "failed", apks: [], logs: "" };
		try {
			context = await this.context(request);
			result.logPath = context.logPath;
			result.project = await inspectAndroidProject(request.cwd, request.task);
			context.log("inspect", `${result.project.task}, Gradle ${result.project.gradleVersion ?? "project wrapper"}, SDK ${result.project.sdkPlatform}, JDK ${result.project.javaVersion}, ${this.arch}`);
			for (const warning of result.project.warnings) context.log("inspect", warning);
			result.toolchain = await this.toolchain(result.project);
			if (action === "inspect") {
				if (result.toolchain.missing.length === 0) await this.verify(result.project, context);
				result.status = result.toolchain.missing.length ? "missing" : "ready";
				return result;
			}
			if (this.arch !== "arm64" && this.arch !== "aarch64") throw new Error(`On-device Android builds require ARM64, received ${this.arch}`);
			if (this.platform !== "android" && !this.env.BAMBAO_PROOT) throw new Error("On-device builds require Bambao's Android runtime and BAMBAO_PROOT");
			const project = result.project;
			await serialized(this.rootfs, context.signal, async () => {
				await this.prepareEnvironment(project, context!);
				await this.verify(project, context!);
			});
			result.toolchain = await this.toolchain(project);
			if (result.toolchain.missing.length) throw new Error(`Toolchain incomplete after preparation: ${result.toolchain.missing.join(", ")}`);
			if (action === "prepare") { result.status = "ready"; return result; }
			await serialized(`project:${project.cwd}`, context.signal, async () => {
				const wrapperJar = join(project.cwd, "gradle/wrapper/gradle-wrapper.jar");
				if (!await exists(wrapperJar)) await this.prepareWrapper(project, context!);
				const runId = randomUUID();
				const initScript = join(this.home, `apk-outputs-${runId}.gradle`);
				const manifest = join(this.home, `apk-outputs-${runId}.jsonl`);
				const projectProperties = await readFile(join(project.cwd, "local.properties")).catch((error) => {
					if (error.code !== "ENOENT") throw error;
					return undefined;
				});
				const localProperties = projectProperties ? join(this.home, `local-${runId}.properties`) : undefined;
				let outputs: string;
				try {
					if (localProperties && projectProperties) {
						await writeFile(localProperties, Buffer.concat([projectProperties, Buffer.from("\n\nsdk.dir=/bambao-build/sdk\n")]), { mode: 0o600 });
					}
					await writeFile(manifest, "");
					// The task graph also includes packaging tasks when Gradle reuses UP-TO-DATE outputs.
					// Reading their declared outputs avoids treating unrelated stale APKs as this build.
					await writeFile(initScript, [
						"import groovy.json.JsonOutput",
						"gradle.taskGraph.afterTask { task, state ->",
						"  if (state.failure == null && task.name ==~ /(?i)(package|assemble|install).*/) {",
						"    def manifest = new File(System.getProperty('bambao.apkOutputManifest'))",
						"    task.outputs.files.files.each { output ->",
						"      def apks = output.isDirectory() ? task.project.fileTree(output).matching { include '**/*.apk' }.files : [output]",
						"      apks.findAll { it.isFile() && it.name.endsWith('.apk') }.each { apk ->",
						"        manifest.append(JsonOutput.toJson(apk.absolutePath) + '\\n', 'UTF-8')",
						"      }",
						"    }",
						"  }",
						"}",
					].join("\n"));
					context!.log("compile", `Running project wrapper ${project.task}`);
					await this.guest(project, context!, [
						`${this.guestJava(project)}/bin/java`, "-Xmx256m", "-classpath", "/bambao-project/gradle/wrapper/gradle-wrapper.jar", "org.gradle.wrapper.GradleWrapperMain",
						project.task, "--no-daemon", "--no-configuration-cache", "--console=plain", "--stacktrace", "--max-workers=2",
						"-Pandroid.aapt2FromMavenOverride=/bambao-build/native/aapt2",
						"--init-script", `/bambao-build/${basename(initScript)}`,
						`-Dbambao.apkOutputManifest=/bambao-build/${basename(manifest)}`,
						"-Dorg.gradle.java.home=" + this.guestJava(project),
						"-Dorg.gradle.jvmargs=-Xmx1536m -XX:ActiveProcessorCount=2 -Dfile.encoding=UTF-8",
						"-Pkotlin.compiler.execution.strategy=in-process", "-Dorg.gradle.vfs.watch=false",
					], localProperties);
					cancelled(context!.signal);
					outputs = await readFile(manifest, "utf8");
				} finally {
					const temporaryFiles = localProperties ? [initScript, manifest, localProperties] : [initScript, manifest];
					await Promise.all(temporaryFiles.map((file) => rm(file, { force: true }).catch(() => {})));
				}
				const packaged = new Set(outputs.split("\n").filter(Boolean).map((line) => {
					const path: unknown = JSON.parse(line);
					if (typeof path !== "string" || !path.startsWith("/bambao-project/")) throw new Error("Gradle reported an APK outside the project");
					const local = resolve(project.cwd, path.slice("/bambao-project/".length));
					if (relative(project.cwd, local).split(sep).includes("..")) throw new Error("Gradle reported an APK outside the project");
					return local;
				}));
				const paths = [...packaged];
				if (!paths.length) throw new Error(`Gradle task ${project.task} completed without an APK output from its packaging tasks. Bundle tasks produce AABs; use the corresponding assemble task for an APK`);
				for (const sourcePath of paths) {
					cancelled(context!.signal);
					const info = await stat(sourcePath);
					const file = await open(sourcePath, "r");
					const magic = Buffer.alloc(4);
					try { await file.read(magic, 0, 4, 0); } finally { await file.close(); }
					if (info.size < 4 || magic.toString("hex") !== "504b0304") throw new Error(`Invalid or empty APK file: ${sourcePath}`);
					result.apks.push({ sourcePath, size: info.size, sha256: await digestFile(sourcePath) });
				}
				for (const apk of result.apks) {
					let signingDir: string | undefined;
					try {
						cancelled(context!.signal);
						signingDir = await mkdtemp(join(this.home, "sign-"));
						const source = await this.verifiedApk(project, context!, apk.sourcePath, signingDir);
						apk.signing = source === apk.sourcePath ? "project" : "bambao_debug";
						if (apk.signing === "bambao_debug") {
							apk.size = (await stat(source)).size;
							apk.sha256 = await digestFile(source);
						}
						const outputDir = resolve(request.outputDir ?? DEFAULT_ANDROID_APK_OUTPUT);
						await mkdir(outputDir, { recursive: true });
						// Exclusive destination names preserve previous builds and avoid collisions across modules.
						const name = `${basename(project.cwd)}-${relative(project.cwd, apk.sourcePath).replace(/[\\/]/g, "-")}`;
						const target = join(outputDir, `${Date.now()}-${randomUUID().slice(0, 8)}-${name}`);
						const staging = target + ".partial";
						try {
							await copyFile(source, staging);
							cancelled(context!.signal);
							if (await digestFile(staging) !== apk.sha256) throw new Error("Exported APK checksum mismatch");
							await rename(staging, target);
						} finally { await rm(staging, { force: true }).catch(() => {}); }
						apk.path = target;
						context!.log("export", `${target} (${apk.size} bytes, SHA-256 ${apk.sha256})`);
					} catch (error) {
						if (context!.signal.aborted) throw error;
						apk.exportError = `${message(error)}. Original APK retained at ${apk.sourcePath}`;
						context!.log("export", apk.exportError);
					} finally {
						if (signingDir) await rm(signingDir, { recursive: true, force: true }).catch(() => {});
					}
				}
			});
			const failed = result.apks.filter((apk) => apk.exportError);
			if (failed.length) throw new Error(`${failed.length} APK export(s) failed; original APK files and build logs are preserved`);
			result.status = "success";
		} catch (error) {
			const timedOut = context?.signal.aborted && context.signal.reason?.name === "TimeoutError";
			result.status = !timedOut && (request.signal?.aborted || /cancelled/.test(message(error))) ? "cancelled" : "failed";
			result.error = context?.signal.aborted && !request.signal?.aborted ? `Android build timed out: ${message(error)}` : message(error);
			context?.log(result.status, result.error);
		} finally { result.logs = context?.logs ?? result.error ?? ""; }
		return result;
	}

	private guestJava(project: AndroidProject): string { return `/usr/lib/jvm/java-${project.javaVersion}-openjdk-arm64`; }

	private async verifiedApk(project: AndroidProject, context: BuildContext, source: string, staging: string): Promise<string> {
		const apk = `/bambao-project/${relative(project.cwd, source).split(sep).join("/")}`;
		const signer = `/bambao-build/sdk/build-tools/${project.buildToolsVersion}/lib/apksigner.jar`;
		const script = [
			'java="$JAVA_HOME/bin/java"; signer=$1; apk=$2; stage=$3',
			'if "$java" -jar "$signer" verify "$apk"; then exit 0; fi',
			'echo "Signing with the device-local Android debug key"',
			'key=/bambao-build/apk-export-debug.p12',
			'if [ ! -s "$key" ]; then',
			'  umask 077',
			'  "$JAVA_HOME/bin/keytool" -genkeypair -storetype PKCS12 -keystore "$stage/debug.p12" -storepass android -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Bambao Android Debug"',
			'  mv "$stage/debug.p12" "$key"',
			'fi',
			'"$java" -jar "$signer" sign --ks "$key" --ks-key-alias androiddebugkey --ks-pass pass:android --v4-signing-enabled false --out "$stage/signed.apk" "$apk"',
			'"$java" -jar "$signer" verify "$stage/signed.apk"',
		].join("\n");
		context.log("verify", `Checking APK signature for ${basename(source)}`);
		await serialized(`apk-sign:${this.home}`, context.signal, () => this.guest(project, context, [
			"/bin/sh", "-ec", script, "verify-apk-signature", signer, apk, `/bambao-build/${basename(staging)}`,
		]));
		const signed = join(staging, "signed.apk");
		return await exists(signed) ? signed : source;
	}

	private async toolchain(project: AndroidProject): Promise<AndroidToolchain> {
		const missing: string[] = [];
		if (!this.env.BAMBAO_PROOT || !await exists(this.env.BAMBAO_PROOT) || !this.env.PROOT_LOADER || !await exists(this.env.PROOT_LOADER)) missing.push("proot");
		if (!await isArm64Elf(join(this.rootfs, "usr/bin/env"))) missing.push("rootfs");
		const javaHome = join(this.rootfs, this.guestJava(project));
		if (!await isArm64Elf(join(javaHome, "bin/java"))) missing.push("jdk");
		const sdk = join(this.home, "sdk");
		if (!await exists(join(sdk, "cmdline-tools/latest/bin/sdkmanager")) || !await exists(join(sdk, `platforms/${project.sdkPlatform}/android.jar`)) || !await exists(join(sdk, `build-tools/${project.buildToolsVersion}/lib/apksigner.jar`))) missing.push("sdk");
		const aapt2 = join(this.home, "native/aapt2");
		if (!await isArm64Elf(aapt2)) missing.push("aapt2");
		if (this.arch !== "arm64" && this.arch !== "aarch64") missing.push("arm64");
		return { architecture: this.arch, rootfs: this.rootfs, home: this.home, javaHome, sdk, aapt2, missing };
	}

	private async host(context: BuildContext, file: string, args: string[], maxOutputBytes = LOG_LIMIT, stream = true): Promise<BuildCommandResult> {
		cancelled(context.signal);
		const result = await this.run({ file, args, env: this.env, signal: context.signal, timeoutMs: context.request.timeoutMs, maxOutputBytes, onOutput: stream ? (text) => context.log("process", text) : undefined });
		if (result.exitCode !== 0) throw new Error(`${basename(file)} failed with exit code ${result.exitCode}\n${result.output}`);
		return result;
	}

	private async guest(project: AndroidProject, context: BuildContext, command: string[], localProperties?: string): Promise<BuildCommandResult> {
		const proot = this.env.BAMBAO_PROOT;
		if (!proot || !this.env.PROOT_LOADER) throw new Error("This APK must bundle ARM64 PRoot and its loader (BAMBAO_PROOT and PROOT_LOADER)");
		await mkdir(join(this.home, "tmp"), { recursive: true });
		await mkdir(this.env.PROOT_TMP_DIR!, { recursive: true });
		await mkdir(join(this.rootfs, "tmp"), { recursive: true });
		await mkdir(join(this.rootfs, "root"), { recursive: true });
		const args = ["--link2symlink", "-0", "-r", this.rootfs, "-b", "/dev", "-b", "/proc", "-b", "/sys", "-b", `${this.home}:/bambao-build`, "-b", `${project.cwd}:/bambao-project`, "-w", "/bambao-project"];
		if (localProperties) args.push("-b", `${localProperties}:/bambao-project/local.properties!`);
		for (const directory of ["/storage", "/sdcard"]) if (await exists(directory)) args.push("-b", directory);
		const certificate = this.env.BAMBAO_CACERT;
		if (certificate && await exists(certificate)) args.push("-b", `${certificate}:/etc/ssl/certs/ca-certificates.crt`);
		args.push("/usr/bin/env", "-i", "HOME=/root", "LANG=C.UTF-8", "TMPDIR=/tmp", "PATH=" + `${this.guestJava(project)}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, "JAVA_HOME=" + this.guestJava(project), "ANDROID_HOME=/bambao-build/sdk", "ANDROID_SDK_ROOT=/bambao-build/sdk", "GRADLE_USER_HOME=/bambao-build/gradle", "DEBIAN_FRONTEND=noninteractive", "SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt", ...command);
		return this.host(context, proot, args);
	}

	private async verify(project: AndroidProject, context: BuildContext): Promise<void> {
		context.log("verify", "Checking ARM64 Java, sdkmanager and resource compiler inside PRoot");
		await this.guest(project, context, ["/bin/sh", "-ec", `${quote(this.guestJava(project) + "/bin/java")} -version; /bambao-build/native/aapt2 version; /bambao-build/sdk/cmdline-tools/latest/bin/sdkmanager --version`]);
	}

	private async download(context: BuildContext, urls: string[], expected: string, algorithm = "sha256"): Promise<string> {
		if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(expected)) throw new Error("Download checksum missing or invalid");
		const cache = join(this.home, "downloads");
		await mkdir(cache, { recursive: true });
		const target = join(cache, expected);
		if (await exists(target) && await digestFile(target, algorithm) === expected) {
			context.log("download", `Reusing verified ${basename(urls[0]!)}`);
			return target;
		}
		const failures: string[] = [];
		for (const url of urls) {
			cancelled(context.signal);
			const partial = `${target}.${randomUUID()}.partial`;
			try {
				context.log("download", url);
				const response = await fetch(url, { signal: context.signal, redirect: "follow" });
				if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
				const file = await open(partial, "wx", 0o600);
				const hash = createHash(algorithm);
				let size = 0;
				let reported = 0;
				try {
					for await (const chunk of response.body) {
						cancelled(context.signal);
						size += chunk.byteLength;
						if (size > 768 * 1024 * 1024) throw new Error("Archive exceeds 768 MiB limit");
						hash.update(chunk);
						await file.write(chunk);
						if (size - reported > 8 * 1024 * 1024) { context.log("download", `${Math.round(size / 1024 / 1024)} MiB received`); reported = size; }
					}
				} finally { await file.close(); }
				if (hash.digest("hex") !== expected) throw new Error("Archive checksum mismatch");
				await rename(partial, target);
				return target;
			} catch (error) {
				if (context.signal.aborted) throw error;
				failures.push(`${url}: ${message(error)}`);
			} finally { await rm(partial, { force: true }).catch(() => {}); }
		}
		throw new Error(`Unable to download a verified tool archive\n${failures.join("\n")}`);
	}

	private async prepareEnvironment(project: AndroidProject, context: BuildContext): Promise<void> {
		let tools = await this.toolchain(project);
		if (tools.missing.includes("proot")) throw new Error("The installed Bambao APK lacks its executable ARM64 PRoot/loader. Reinstall an APK bundling BAMBAO_PROOT and PROOT_LOADER; Android prevents executing a downloaded replacement from app data");
		if (tools.missing.includes("rootfs")) await this.prepareRootfs(context);
		tools = await this.toolchain(project);
		if (tools.missing.some((tool) => ["jdk", "aapt2", "sdk"].includes(tool))) {
			context.log("install", `Installing ARM64 Ubuntu OpenJDK ${project.javaVersion}, certificates and archive utilities through signed Ubuntu apt repositories`);
			const reinstall = tools.missing.includes("jdk") && await exists(join(this.rootfs, this.guestJava(project), "bin/java")) ? " --reinstall" : "";
			await this.guest(project, context, ["/bin/sh", "-ec", `apt-get update; dpkg --configure -a || apt-get -f install -y; apt-get install -y --no-install-recommends${reinstall} openjdk-${project.javaVersion}-jdk-headless ca-certificates unzip python3;`]);
		}
		if (tools.missing.includes("sdk") && !await exists(join(this.home, "sdk/cmdline-tools/latest/bin/sdkmanager"))) await this.prepareCommandlineTools(project, context);
		if (tools.missing.includes("aapt2")) await this.prepareNativeTools(project, context);
		tools = await this.toolchain(project);
		if (tools.missing.includes("sdk")) {
			context.log("licenses", "Accepting the Android SDK licenses for this requested build. Full license text is written to the build log");
			await this.guest(project, context, ["/bin/sh", "-ec", "yes | /bambao-build/sdk/cmdline-tools/latest/bin/sdkmanager --sdk_root=/bambao-build/sdk --licenses"]);
			context.log("install", `Android platform ${project.sdkPlatform}, build-tools ${project.buildToolsVersion}`);
			await this.guest(project, context, ["/bambao-build/sdk/cmdline-tools/latest/bin/sdkmanager", "--sdk_root=/bambao-build/sdk", `platforms;${project.sdkPlatform}`, `build-tools;${project.buildToolsVersion}`]);
		}
	}

	private async prepareWrapper(project: AndroidProject, context: BuildContext): Promise<void> {
		if (!project.gradleVersion) throw new Error("Missing gradle-wrapper.jar and wrapper distribution version could not be determined. Restore the project's wrapper JAR");
		const version = project.gradleVersion;
		context.log("download", `Preparing the project's Gradle ${version} wrapper JAR`);
		const response = await fetch(`https://services.gradle.org/distributions/gradle-${version}-wrapper.jar.sha256`, { signal: context.signal });
		if (!response.ok) throw new Error(`Gradle wrapper checksum HTTP ${response.status}`);
		const checksum = (await response.text()).trim();
		if (!/^[a-f0-9]{64}$/.test(checksum)) throw new Error("Gradle wrapper checksum response is invalid");
		const tag = version.split(".").length === 2 ? `${version}.0` : version;
		const url = `https://raw.githubusercontent.com/gradle/gradle/v${tag}/gradle/wrapper/gradle-wrapper.jar`;
		const verified = await this.download(context, [url, `https://ghfast.top/${url}`], checksum);
		const target = join(project.cwd, "gradle/wrapper/gradle-wrapper.jar");
		const staging = `${target}.${randomUUID()}.partial`;
		try {
			await copyFile(verified, staging);
			cancelled(context.signal);
			await rename(staging, target);
		} finally { await rm(staging, { force: true }).catch(() => {}); }
	}

	private async prepareRootfs(context: BuildContext): Promise<void> {
		const archive = await this.download(context, ROOTFS_URLS, ROOTFS_SHA256);
		const staging = `${this.rootfs}.apk-build-${randomUUID()}`;
		await mkdir(staging, { recursive: true });
		try {
			context.log("install", "Extracting verified Ubuntu ARM64 root filesystem");
			// Android toybox tar and the bundled tar both support -tzf and -xzf.
			const listing = await this.host(context, "tar", ["-tzf", archive], 4 * 1024 * 1024, false);
			for (const entry of listing.output.split("\n").filter(Boolean)) {
				if (entry.startsWith("/") || entry.split("/").includes("..")) throw new Error(`Unsafe rootfs archive entry: ${entry}`);
			}
			const excludes = ROOTFS_HARD_LINKS.flatMap(([, path]) => ["--exclude", path]);
			await this.host(context, "tar", ["-xozf", archive, ...excludes, "-C", staging]);
			for (const [source, path] of ROOTFS_HARD_LINKS) await copyFile(join(staging, source), join(staging, path));
			if (!await exists(join(staging, "usr/bin/env"))) throw new Error("Ubuntu archive does not contain usr/bin/env");
			await mkdir(join(staging, "etc"), { recursive: true });
			await writeFile(join(staging, "etc/resolv.conf"), "nameserver 1.1.1.1\nnameserver 8.8.8.8\n");
			if (await exists(this.rootfs)) await rename(this.rootfs, `${this.rootfs}.incomplete-${Date.now()}`);
			await rename(staging, this.rootfs);
		} finally { await rm(staging, { recursive: true, force: true }).catch(() => {}); }
	}

	private async extractZip(project: AndroidProject, context: BuildContext, archive: string, destination: string): Promise<void> {
		const zipGuest = `/bambao-build/${relative(this.home, archive).split(sep).join("/")}`;
		const destinationGuest = `/bambao-build/${relative(this.home, destination).split(sep).join("/")}`;
		// Validate paths and CRCs before extraction. SDK ZIPs need no symlinks.
		await this.guest(project, context, ["/usr/bin/python3", "-c", [
			"import pathlib, stat, sys, zipfile",
			"with zipfile.ZipFile(sys.argv[1]) as z:",
			" for f in z.infolist():",
			"  p = pathlib.PurePosixPath(f.filename)",
			"  if p.is_absolute() or '..' in p.parts or '\\\\' in f.filename or stat.S_ISLNK(f.external_attr >> 16): raise ValueError('Unsafe ZIP entry: ' + f.filename)",
			" if sum(f.file_size for f in z.infolist()) > 2147483648: raise ValueError('ZIP expanded size exceeds 2 GiB')",
			" if z.testzip() is not None: raise ValueError('ZIP CRC integrity check failed')",
			" z.extractall(sys.argv[2])",
		].join("\n"), zipGuest, destinationGuest]);
	}

	private async prepareCommandlineTools(project: AndroidProject, context: BuildContext): Promise<void> {
		context.log("download", "Reading Google's Android SDK repository checksums");
		const response = await fetch("https://dl.google.com/android/repository/repository2-1.xml", { signal: context.signal });
		if (!response.ok) throw new Error(`Android SDK repository HTTP ${response.status}`);
		const xml = await response.text();
		if (xml.length > 8 * 1024 * 1024) throw new Error("Android SDK repository metadata too large");
		const packages = [...xml.matchAll(/<remotePackage\b[^>]*path="cmdline-tools;[^"]+"[^>]*>([\s\S]*?)<\/remotePackage>/g)];
		// Revision 19 runs on JDK 17 and 21. Newer SDK manager JVM requirements can change.
		const latest = packages.find((entry) => entry[0].includes('path="cmdline-tools;19.0"'));
		const linux = [...(latest?.[1] ?? "").matchAll(/<archive>([\s\S]*?)<\/archive>/g)].find((entry) => /<host-os>linux<\/host-os>/.test(entry[1]!))?.[1];
		const url = linux?.match(/<url>([^<]+)<\/url>/)?.[1];
		const checksum = linux?.match(/<checksum\b[^>]*>([a-f0-9]+)<\/checksum>/)?.[1];
		if (!url || !/^commandlinetools-linux-[\w.-]+\.zip$/.test(url) || !checksum) throw new Error("Google SDK repository lacks a verified Linux command-line-tools archive");
		const archive = await this.download(context, [`https://dl.google.com/android/repository/${url}`], checksum, checksum.length === 40 ? "sha1" : "sha256");
		const staging = join(this.home, `cmdline-${randomUUID()}`);
		try {
			await this.extractZip(project, context, archive, staging);
			if (!await exists(join(staging, "cmdline-tools/bin/sdkmanager"))) throw new Error("Invalid SDK command-line-tools layout");
			await this.guest(project, context, ["/bin/chmod", "-R", "u+rx", `/bambao-build/${basename(staging)}/cmdline-tools/bin`]);
			await mkdir(join(this.home, "sdk/cmdline-tools"), { recursive: true });
			const target = join(this.home, "sdk/cmdline-tools/latest");
			if (await exists(target)) await rename(target, `${target}.incomplete-${Date.now()}`);
			await rename(join(staging, "cmdline-tools"), target);
		} finally { await rm(staging, { recursive: true, force: true }).catch(() => {}); }
	}

	private async prepareNativeTools(project: AndroidProject, context: BuildContext): Promise<void> {
		const archive = await this.download(context, [NATIVE_URL, `https://ghfast.top/${NATIVE_URL}`], NATIVE_SHA256);
		const staging = join(this.home, `native-${randomUUID()}`);
		try {
			await this.extractZip(project, context, archive, staging);
			const find = async (directory: string): Promise<string | undefined> => {
				for (const entry of await readdir(directory, { withFileTypes: true })) {
					if (entry.isFile() && entry.name === "aapt2") return join(directory, entry.name);
					if (entry.isDirectory()) { const found = await find(join(directory, entry.name)); if (found) return found; }
				}
				return undefined;
			};
			const aapt2 = await find(staging);
			if (!aapt2) throw new Error("ARM64 SDK tools archive contains no aapt2");
			const header = Buffer.alloc(64);
			const file = await open(aapt2, "r");
			try { await file.read(header, 0, 64, 0); } finally { await file.close(); }
			if (header.toString("hex", 0, 4) !== "7f454c46" || header[4] !== 2 || header[5] !== 1 || header.readUInt16LE(18) !== 183) throw new Error("Downloaded aapt2 is not an ARM64 little-endian ELF64 executable");
			await mkdir(join(staging, "selected"));
			await copyFile(aapt2, join(staging, "selected/aapt2"));
			await this.guest(project, context, ["/bin/chmod", "0755", `/bambao-build/${basename(staging)}/selected/aapt2`]);
			await this.guest(project, context, [`/bambao-build/${basename(staging)}/selected/aapt2`, "version"]);
			const target = join(this.home, "native");
			if (await exists(target)) await rename(target, `${target}.incomplete-${Date.now()}`);
			await rename(join(staging, "selected"), target);
		} finally { await rm(staging, { recursive: true, force: true }).catch(() => {}); }
	}

}
