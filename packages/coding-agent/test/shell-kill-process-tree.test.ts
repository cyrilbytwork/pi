import type * as ChildProcess from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { killProcessTree, killTrackedDetachedChildren, trackDetachedChildPid } from "../src/utils/shell.ts";

const { spawnMock, spawnSyncMock } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	spawnSyncMock: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawn: spawnMock,
	spawnSync: spawnSyncMock,
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

// Regression coverage for #11252: stop-before-kill is macOS-only and best-effort.
describe("killProcessTree", () => {
	beforeEach(() => {
		Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
		vi.spyOn(process, "kill").mockReturnValue(true);
		spawnSyncMock.mockReset().mockReturnValue({ status: 0, stdout: "" });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		spawnMock.mockReset();
		spawnSyncMock.mockReset();
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
	});

	it("stops the macOS process group before killing it without resuming it", () => {
		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
		]);
	});

	it("still kills the group when stopping fails", () => {
		vi.mocked(process.kill).mockImplementationOnce(() => {
			throw new Error("stop failed");
		});

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
		]);
	});

	it("falls back to killing the shell when the group kill fails", () => {
		vi.mocked(process.kill).mockImplementation((pid, signal) => {
			if (pid < 0 && signal === "SIGKILL") throw new Error("group kill failed");
			return true;
		});

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
			[1234, "SIGKILL"],
		]);
	});

	it("tolerates failure of both group signals and the fallback", () => {
		vi.mocked(process.kill).mockImplementation(() => {
			throw new Error("process no longer exists");
		});

		expect(() => killProcessTree(1234)).not.toThrow();
		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
			[1234, "SIGKILL"],
		]);
	});

	it("kills detached descendants without signalling unrelated members of their group", () => {
		spawnSyncMock.mockReturnValue({
			status: 0,
			stdout: "1234 1 1234\n2000 1234 1234\n3000 2000 3000\n3001 3000 3000\n4000 1 3000\n",
		});

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[3000, "SIGSTOP"],
			[3001, "SIGSTOP"],
			[3001, "SIGKILL"],
			[3000, "SIGKILL"],
			[-1234, "SIGKILL"],
		]);
	});

	it("still kills the original group if process enumeration fails", () => {
		spawnSyncMock.mockImplementation(() => {
			throw new Error("ps is unavailable");
		});

		expect(() => killProcessTree(1234)).not.toThrow();
		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
		]);
	});

	it("ignores malformed process rows and never signals PID zero", () => {
		spawnSyncMock.mockReturnValue({
			status: 0,
			stdout: "1234 1 1234\n0 1234 0\n-3000 1234 3000\n3000 1234 0\ngarbage\n",
		});

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
		]);
	});

	it("ignores partial output from an unsuccessful process snapshot", () => {
		spawnSyncMock.mockReturnValue({ status: null, stdout: "3000 1234 3000\n" });

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[-1234, "SIGKILL"],
		]);
	});

	it("does not visit duplicate descendant PIDs twice", () => {
		spawnSyncMock.mockReturnValue({ status: 0, stdout: "3000 1234 3000\n3000 1234 3000\n" });

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[-1234, "SIGSTOP"],
			[3000, "SIGSTOP"],
			[3000, "SIGKILL"],
			[-1234, "SIGKILL"],
		]);
	});

	it("kills detached descendants on Linux too", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		spawnSyncMock.mockReturnValue({ status: 0, stdout: "1234 1 1234\n3000 1234 3000\n" });

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([
			[3000, "SIGSTOP"],
			[3000, "SIGKILL"],
			[-1234, "SIGKILL"],
		]);
	});

	it("leaves Windows taskkill tree cleanup unchanged", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		spawnMock.mockReturnValue({ once: vi.fn() });

		killProcessTree(1234);

		expect(spawnSyncMock).not.toHaveBeenCalled();
		expect(spawnMock).toHaveBeenCalledWith(
			expect.stringMatching(/taskkill.exe$/),
			["/F", "/T", "/PID", "1234"],
			expect.objectContaining({ detached: true, windowsHide: true }),
		);
	});

	it("keeps Linux group termination unchanged", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });

		killProcessTree(1234);

		expect(vi.mocked(process.kill).mock.calls).toEqual([[-1234, "SIGKILL"]]);
	});
});

// Shutdown paths exit right after killing the tracked shells. On Windows an asynchronous taskkill lost
// that race: libuv's job object killed the shell first, and taskkill /T then missed its descendants.
describe("killTrackedDetachedChildren", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		spawnMock.mockReset();
		spawnSyncMock.mockReset();
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
	});

	it("waits for one taskkill of all tracked trees on Windows", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		trackDetachedChildPid(1234);
		trackDetachedChildPid(5678);

		killTrackedDetachedChildren();

		expect(spawnMock).not.toHaveBeenCalled();
		expect(spawnSyncMock).toHaveBeenCalledTimes(1);
		expect(spawnSyncMock).toHaveBeenCalledWith(
			expect.stringMatching(/taskkill.exe$/),
			["/F", "/T", "/PID", "1234", "/PID", "5678"],
			expect.objectContaining({ timeout: 2000, windowsHide: true }),
		);

		killTrackedDetachedChildren();
		expect(spawnSyncMock).toHaveBeenCalledTimes(1);
	});

	it("kills each tracked process group on POSIX", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		vi.spyOn(process, "kill").mockReturnValue(true);
		trackDetachedChildPid(1234);

		killTrackedDetachedChildren();

		expect(spawnSyncMock).toHaveBeenCalledWith(
			"/bin/ps",
			["-axo", "pid=,ppid=,pgid="],
			expect.objectContaining({ timeout: 1000 }),
		);
		expect(vi.mocked(process.kill).mock.calls).toEqual([[-1234, "SIGKILL"]]);
	});
});
