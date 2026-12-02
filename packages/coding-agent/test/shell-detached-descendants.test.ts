import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createLocalShellOperations } from "../src/core/tools/bash.ts";

function isRunning(pid: number): boolean {
	try {
		const status = execFileSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", timeout: 1000 });
		return status.trim().length > 0 && !status.trim().startsWith("Z");
	} catch {
		return false;
	}
}

// A detached descendant has its own process group. Killing only the shell group must not leave it alive.
const scenarios = process.platform === "darwin" ? (["detached spawn", "PTY"] as const) : (["detached spawn"] as const);

describe.skipIf(process.platform === "win32").each(scenarios)("shell %s descendant cleanup", (scenario) => {
	it.each(["abort", "timeout"] as const)("kills a detached descendant on %s", async (operation) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-detached-descendant-"));
		const readyPath = join(directory, "ready.json");
		const controller = new AbortController();
		const operations = createLocalShellOperations("bash", () => ({ shell: process.execPath, args: ["-e"] }));
		const childSource = `
			process.on("SIGHUP", () => {});
			require("node:fs").writeFileSync(${JSON.stringify(`${readyPath}.tmp`)}, String(process.pid));
			require("node:fs").renameSync(${JSON.stringify(`${readyPath}.tmp`)}, ${JSON.stringify(readyPath)});
			setInterval(() => {}, 1000);
		`;
		const command = `
			console.log(process.pid);
			${
				scenario === "PTY"
					? `require("node:child_process").spawn("script", ["-q", "/dev/null", process.execPath, "-e", ${JSON.stringify(childSource)}], { stdio: "ignore" });`
					: `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(childSource)}], { detached: true, stdio: "ignore" });`
			}
			setInterval(() => {}, 1000);
		`;
		let output = "";
		let descendantPid: number | undefined;
		const execution = operations
			.exec(command, directory, {
				onData: (data) => {
					output += data.toString();
				},
				signal: controller.signal,
				timeout: operation === "timeout" ? 2 : 10,
			})
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		try {
			await vi.waitFor(() => expect(existsSync(readyPath)).toBe(true), { timeout: 5000 });
			const childPid = Number(readFileSync(readyPath, "utf8"));
			expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
			descendantPid = childPid;
			expect(isRunning(childPid)).toBe(true);
			if (operation === "abort") controller.abort();

			const error = await execution;
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toBe(operation === "abort" ? "aborted" : "timeout:2");
			await vi.waitFor(() => expect(isRunning(childPid)).toBe(false), { timeout: 1000 });
		} finally {
			controller.abort();
			await execution;
			if (descendantPid === undefined && existsSync(readyPath)) {
				const childPid = Number(readFileSync(readyPath, "utf8"));
				if (Number.isSafeInteger(childPid) && childPid > 0) descendantPid = childPid;
			}
			if (descendantPid !== undefined) {
				try {
					process.kill(descendantPid, "SIGKILL");
				} catch {
					// The corrected cleanup has already killed it.
				}
			}
			const shellPid = Number(output.trim());
			if (Number.isSafeInteger(shellPid) && shellPid > 0) {
				try {
					process.kill(shellPid, "SIGKILL");
				} catch {
					// The shell has already exited.
				}
			}
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
