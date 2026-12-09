import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform === "win32")("passes paths and arguments containing spaces through the Android agent dispatcher", () => {
	const data = mkdtempSync(join(tmpdir(), "bambao agent "));
	try {
		const rootfs = join(data, "rootfs");
		mkdirSync(join(rootfs, "opt/node/bin"), { recursive: true });
		writeFileSync(join(rootfs, "opt/node/bin/node"), "", { mode: 0o755 });
		const proot = join(data, "proot");
		writeFileSync(proot, '#!/bin/sh\nprintf "%s\\0" "$@"\n', { mode: 0o755 });
		const launcher = join(data, "codex");
		copyFileSync(fileURLToPath(new URL("../scripts/android/agentrun.sh", import.meta.url)), launcher);
		chmodSync(launcher, 0o755);
		const result = spawnSync("sh", [launcher, "app-server", "argument with spaces"], {
			cwd: data, encoding: "utf8", env: { ...process.env, BAMBAO_ROOTFS: rootfs, BAMBAO_PROOT: proot, BAMBAO_ANDROID_DATA: data, BAMBAO_CACERT: join(data, "CA file.pem") },
		});
		expect(result.status, result.stderr).toBe(0);
		const args = result.stdout.split("\0").filter(Boolean);
		expect(args.slice(0, 5)).toEqual(["--link2symlink", "-i", "1000:1000", "-r", rootfs]);
		expect(args).toContain(`${join(data, "CA file.pem")}:/etc/ssl/certs/ca-certificates.crt`);
		expect(args).toContain(`${data}:${data}`);
		expect(args).toContain("RUSTUP_HOME=/opt/rust/rustup");
		expect(args).toContain("GIT_EXEC_PATH");
		expect(args.slice(-3)).toEqual(["/opt/agents/bin/codex", "app-server", "argument with spaces"]);
		const alias = join(data, "Android storage alias");
		symlinkSync(data, alias);
		const aliased = spawnSync("sh", [launcher, "--version"], {
			cwd: data, encoding: "utf8", env: { ...process.env, BAMBAO_ROOTFS: rootfs, BAMBAO_PROOT: proot, BAMBAO_ANDROID_DATA: alias },
		});
		expect(aliased.status, aliased.stderr).toBe(0);
		const aliasArgs = aliased.stdout.split("\0").filter(Boolean);
		expect(aliasArgs).toContain(`${alias}:${alias}`);
		expect(aliasArgs).toContain(`${data}:${data}`);
		const npm = spawnSync("sh", [launcher, "--npm", "--version"], { cwd: data, encoding: "utf8", env: { ...process.env, BAMBAO_ROOTFS: rootfs, BAMBAO_PROOT: proot, BAMBAO_ANDROID_DATA: data } });
		expect(npm.status, npm.stderr).toBe(0);
		expect(npm.stdout.split("\0").filter(Boolean).slice(-3)).toEqual(["/opt/node/bin/node", "/opt/node/lib/node_modules/npm/bin/npm-cli.js", "--version"]);
	} finally {
		rmSync(data, { recursive: true, force: true });
	}
});
