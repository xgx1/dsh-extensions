import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
//#region src/core.ts
/**
* Thin supervisor for the Rust core sidecar (dsh-key-pool-core).
*
* The Rust core owns the whole local auto-router service (HTTP /v1 proxy, /status,
* quota polling, usage ledger, login checks). This module owns only path resolution,
* process spawn/restart/shutdown, and forwarding the child's log lines.
*/
function nonEmpty(value) {
	const trimmed = value?.trim();
	return trimmed ? trimmed : void 0;
}
const MAX_LINE_CHARS = 4e3;
const STABLE_RESET_MS = 6e4;
/** Resolve the Rust core binary, honoring win32 .exe and CARGO_TARGET_DIR. */
function resolveCorePath(env = process.env) {
	const binName = process.platform === "win32" ? "dsh-key-pool-core.exe" : "dsh-key-pool-core";
	const local = fileURLToPath(new URL("../rust/target/release/" + binName, import.meta.url));
	const targetDir = nonEmpty(env.CARGO_TARGET_DIR);
	if (targetDir !== void 0) {
		const fromEnv = join(targetDir, "release", binName);
		if (existsSync(fromEnv) || !existsSync(local)) return fromEnv;
	}
	return local;
}
/** Resolve the auto-router JSON config path and optional extra pool config. */
function resolveConfigPaths(config = {}, env = process.env) {
	const dshHome = nonEmpty(env.DSH_HOME);
	const defaultConfig = dshHome !== void 0 ? join(dshHome, "bin", "auto-router.json") : join(homedir(), ".dsh", "bin", "auto-router.json");
	const configPath = nonEmpty(config.configPath) ?? nonEmpty(env.AUTO_ROUTER_CONFIG) ?? defaultConfig;
	const extra = nonEmpty(config.extraConfigPath) ?? nonEmpty(env.AUTO_ROUTER_EXTRA);
	return extra !== void 0 ? {
		configPath,
		extraConfigPath: extra
	} : { configPath };
}
/** Supervises one long-running Rust core child process with restart-on-crash. */
var CoreSupervisor = class {
	core;
	configPath;
	extraConfigPath;
	env;
	restartDelayMs;
	maxRestartDelayMs;
	stopTimeoutMs;
	spawnFn;
	log;
	warn;
	child;
	closing = false;
	restartTimer;
	restartDelay;
	startedAt = 0;
	outBuf = "";
	errBuf = "";
	constructor(options) {
		this.core = options.core;
		this.configPath = options.configPath;
		this.extraConfigPath = options.extraConfigPath;
		this.env = options.env;
		this.restartDelayMs = options.restartDelayMs ?? 3e3;
		this.maxRestartDelayMs = options.maxRestartDelayMs ?? 3e4;
		this.stopTimeoutMs = options.stopTimeoutMs ?? 2e3;
		this.spawnFn = options.spawnFn ?? spawn;
		this.log = options.log ?? (() => {});
		this.warn = options.warn ?? (() => {});
		this.restartDelay = this.restartDelayMs;
	}
	/** Whether a child process handle currently exists. */
	get running() {
		return this.child !== void 0;
	}
	/** Start (or restart) the child process. Never throws. */
	start() {
		if (this.closing || this.child !== void 0) return;
		const args = ["--config", this.configPath];
		if (this.extraConfigPath !== void 0) args.push("--extra", this.extraConfigPath);
		const env = {
			...process.env,
			AUTO_ROUTER_NODE: process.execPath,
			...this.env ?? {}
		};
		let child;
		try {
			child = this.spawnFn(this.core, args, {
				env,
				stdio: [
					"ignore",
					"pipe",
					"pipe"
				]
			});
		} catch (error) {
			this.warn("key-pool-core: spawn failed: " + String(error));
			this.scheduleRestart();
			return;
		}
		this.child = child;
		this.startedAt = Date.now();
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk) => {
			this.outBuf += chunk;
			this.drainLines(true);
		});
		child.stderr?.on("data", (chunk) => {
			this.errBuf += chunk;
			this.drainLines(false);
		});
		child.once("error", (error) => {
			this.warn("key-pool-core: child error: " + String(error));
		});
		child.once("close", (code, signal) => {
			this.flushBuffers();
			if (this.child === child) this.child = void 0;
			if (this.closing) return;
			this.warn("key-pool-core: exited code=" + String(code) + " signal=" + String(signal));
			if (Date.now() - this.startedAt >= STABLE_RESET_MS) this.restartDelay = this.restartDelayMs;
			this.scheduleRestart();
		});
	}
	/** Stop supervising and terminate the child (SIGTERM, then SIGKILL after grace). */
	async stop() {
		this.closing = true;
		if (this.restartTimer !== void 0) {
			clearTimeout(this.restartTimer);
			this.restartTimer = void 0;
		}
		const child = this.child;
		if (child === void 0) return;
		await new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(killTimer);
				resolve();
			};
			const killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {}
			}, this.stopTimeoutMs);
			killTimer.unref?.();
			child.once("close", finish);
			try {
				child.kill("SIGTERM");
			} catch {
				finish();
			}
		});
		if (this.child === child) this.child = void 0;
		this.flushBuffers();
	}
	scheduleRestart() {
		if (this.closing || this.restartTimer !== void 0) return;
		const delay = this.restartDelay;
		this.restartDelay = Math.min(this.maxRestartDelayMs, Math.max(this.restartDelayMs, Math.round(this.restartDelay * 2)));
		this.warn("key-pool-core: restarting in " + String(delay) + "ms");
		this.restartTimer = setTimeout(() => {
			this.restartTimer = void 0;
			this.start();
		}, delay);
		this.restartTimer.unref?.();
	}
	drainLines(isStdout) {
		const source = isStdout ? "outBuf" : "errBuf";
		let buf = this[source];
		let idx = buf.indexOf("\n");
		while (idx >= 0) {
			this.emitLine(buf.slice(0, idx), isStdout);
			buf = buf.slice(idx + 1);
			idx = buf.indexOf("\n");
		}
		if (buf.length > MAX_LINE_CHARS) {
			this.emitLine(buf, isStdout);
			buf = "";
		}
		this[source] = buf;
	}
	flushBuffers() {
		if (this.outBuf) {
			this.emitLine(this.outBuf, true);
			this.outBuf = "";
		}
		if (this.errBuf) {
			this.emitLine(this.errBuf, false);
			this.errBuf = "";
		}
	}
	emitLine(line, isStdout) {
		const text = line.trimEnd();
		if (!text) return;
		this[isStdout ? "log" : "warn"](text.length > MAX_LINE_CHARS ? text.slice(0, MAX_LINE_CHARS) : text);
	}
};
//#endregion
//#region src/index.ts
const name = "dsh-key-pool";
/**
* Install the core supervisor. Never throws synchronously: a missing binary or
* failed spawn is logged and retried so the GUI keeps working.
*/
function apply(ctx, config = {}) {
	if (config.enabled === false) {
		ctx.logger.info("key-pool: disabled by config; Rust core not started");
		return;
	}
	const paths = resolveConfigPaths(config);
	const supervisor = new CoreSupervisor({
		core: config.core ?? resolveCorePath(),
		configPath: paths.configPath,
		extraConfigPath: paths.extraConfigPath,
		env: config.env,
		restartDelayMs: config.restartDelayMs,
		log: (line) => ctx.logger.info(line),
		warn: (line) => ctx.logger.warn(line)
	});
	ctx.effect(() => {
		supervisor.start();
		return async () => {
			await supervisor.stop();
		};
	}, "dsh-key-pool: supervise Rust core");
}
//#endregion
export { CoreSupervisor, apply, name, resolveConfigPaths, resolveCorePath };
