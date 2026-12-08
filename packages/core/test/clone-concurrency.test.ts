import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cloneRepo } from "../src/clone.ts";

vi.mock("node:child_process", () => ({
	spawn: vi.fn((_file: string, args: string[], options: { cwd: string }) => {
		const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn() });
		queueMicrotask(() => {
			const target = join(options.cwd, args.at(-1)!);
			const marker = join(target, "checkout.txt");
			if (existsSync(marker)) {
				child.stderr.emit("data", Buffer.from("destination already exists"));
				child.emit("close", 1);
				return;
			}
			mkdirSync(target, { recursive: true });
			writeFileSync(marker, "first clone");
			child.emit("close", 0);
		});
		return child;
	}),
}));

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		expect(root.startsWith(join(tmpdir(), "bambao-clone-"))).toBe(true);
		rmSync(root, { recursive: true, force: true });
	}
});

it("preserves the first checkout when concurrent requests clone into the same directory", async () => {
	const root = mkdtempSync(join(tmpdir(), "bambao-clone-"));
	roots.push(root);
	const results = await Promise.allSettled([
		cloneRepo("https://example.com/team/project.git", root),
		cloneRepo("https://example.com/team/project.git", root),
	]);
	expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
	expect(readFileSync(join(root, "project", "checkout.txt"), "utf8")).toBe("first clone");
});
