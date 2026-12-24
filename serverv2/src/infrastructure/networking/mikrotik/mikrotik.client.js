import { RouterOSAPI } from "node-routeros";
import PQueue from "p-queue";
import { lockContext, isRouterWrite } from "./lock-context.js";

const DEFAULT_TIMEOUT_MS = 5000;

export class MikrotikClient {
	constructor() {
		this.connections = new Map();
		this.queues = new Map();
	}

	getRouterKey(router) {
		return `${router.host}:${router.port || 8728}`;
	}

	getQueue(routerKey) {
		if (!this.queues.has(routerKey)) {
			this.queues.set(
				routerKey,
				new PQueue({ concurrency: 1 })
			);
		}

		return this.queues.get(routerKey);
	}

	async connect(router) {
		const key = this.getRouterKey(router);
		if (this.connections.has(key)) return this.connections.get(key);

		const connection = new RouterOSAPI({
			host: router.host,
			user: router.username,
			password: router.password,
			port: router.port || 8728,
			timeout: Math.ceil(DEFAULT_TIMEOUT_MS / 1000)
		});

		try {
			await this.withTimeout(connection.connect(), router, "connect");
		} catch (error) {
			connection.close().catch(() => {});
			throw error;
		}

		connection.on("close", () => this.connections.delete(key));
		connection.on("error", () => this.connections.delete(key));
		this.connections.set(key, connection);
		return connection;
	}

	async execute(
		router,
		command,
		params = [],
		retries = 3
	) {
		const key = this.getRouterKey(router);
		const queue = this.getQueue(key);
		// Captured here: the queue may run the task in another caller's context.
		const assertHeld = isRouterWrite(command) ? lockContext.getStore()?.assertHeld : null;

		return queue.add(async () => {
			for (let attempt = 1; attempt <= retries; attempt++) {
				try {
					let connection =
						this.connections.get(key);

					if (!connection) {
						connection =
							await this.connect(router);
					}

					// Checked before every attempt, right before sending.
					if (assertHeld) await assertHeld();

					return await this.withTimeout(
						connection.write(command, params),
						router
					);
				} catch (error) {
					// NEW: RouterOS sends a `!empty` reply sentence when a
					// query/print command matches zero rows — a completely
					// normal outcome (e.g. looking up a hotspot user that
					// doesn't exist yet, which is exactly what happens on
					// every brand-new account's first activation). This
					// version of node-routeros doesn't recognize `!empty` as
					// a valid sentence and throws instead of resolving with
					// an empty array. Treat it as the empty result it
					// actually is — retrying won't produce a different
					// answer, and it isn't a real failure.
					if (error?.errno === "UNKNOWNREPLY" && /!empty/i.test(error?.message || "")) {
						return [];
					}

					if (error?.code === "LOCK_LOST") throw error;

					this.connections.delete(key);

					if (attempt === retries) {
						throw error;
					}

					await this.sleep(attempt * 1000);
				}
			}
		});
	}

	async disconnect(router) {
		const key = this.getRouterKey(router);
		const connection = this.connections.get(key);

		if (!connection) return;

		try {
			await connection.close();
		} finally {
			this.connections.delete(key);
		}
	}

	async disconnectAll() {
		for (const [key, connection] of this.connections) {
			try {
				await connection.close();
			} finally {
				this.connections.delete(key);
			}
		}
	}

	withTimeout(promise, router, label = "request") {
		let timer;
		const timeout = new Promise((_, reject) => {
			timer = setTimeout(() => {
				const error = new Error(`MikroTik ${label} timed out (${router.host})`);
				error.code = "ETIMEDOUT";
				reject(error);
			}, DEFAULT_TIMEOUT_MS);
		});

		return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
	}

	sleep(ms) {
		return new Promise(resolve => {
			setTimeout(resolve, ms);
		});
	}
}