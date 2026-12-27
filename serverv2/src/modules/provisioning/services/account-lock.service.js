import crypto from "crypto";
import { lockContext } from "../../../infrastructure/networking/mikrotik/lock-context.js";

const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
const RENEW = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One Redis lock per account, held while anything changes that account's
// router access. The owner token stops a holder whose lease expired from
// renewing or releasing a lock that now belongs to someone else.
export class AccountProvisioningLock {
	constructor({ redisClient }) {
		this.redisClient = redisClient;
		this.ttlMs = 60000;
		this.waitMs = 45000;
		this.pollMs = 250;
		this.checkTimeoutMs = 2000;
	}

	keyFor(accountId) {
		return `lock:provisioning:account:${accountId}`;
	}

	// Fails instead of hanging when Redis does not answer.
	async _acquire(key, token) {
		const attempt = this.redisClient.set(key, token, "PX", this.ttlMs, "NX");
		let timer;
		try {
			return await Promise.race([
				attempt,
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(Object.assign(new Error("Redis did not answer"), { code: "LOCK_UNAVAILABLE" })), this.checkTimeoutMs);
				})
			]);
		} catch (error) {
			// If it succeeds late, give the lock straight back.
			attempt.then((ok) => ok && this.redisClient.eval(RELEASE, 1, key, token)).catch(() => {});
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	async withLock(accountId, work, { waitMs = this.waitMs } = {}) {
		if (!accountId) throw new Error("accountId is required to lock provisioning");

		const key = this.keyFor(accountId);
		const token = crypto.randomUUID();
		const deadline = Date.now() + waitMs;

		while (!(await this._acquire(key, token))) {
			if (Date.now() >= deadline) {
				throw Object.assign(new Error("Another network operation is still running for this account"), { code: "LOCK_BUSY" });
			}
			await sleep(this.pollMs);
		}

		// Once lost, stays lost. The lease is only trusted for ttlMs from the last
		// time Redis confirmed it, so a hanging renewal counts as a failure too.
		let lost = false;
		let confirmedAt = Date.now();
		const lose = (why) => {
			if (!lost) console.error(`[AccountProvisioningLock] Lock lost for account ${accountId}: ${why}`);
			lost = true;
		};
		const expired = () => Date.now() - confirmedAt >= this.ttlMs;

		const renewal = setInterval(() => {
			if (lost) return;
			const sentAt = Date.now();
			this.redisClient.eval(RENEW, 1, key, token, this.ttlMs)
				.then((renewed) => {
					if (!renewed) return lose("owned by someone else or expired");
					confirmedAt = Math.max(confirmedAt, sentAt);
				})
				.catch((error) => lose(`renewal failed (${error.message})`));
		}, Math.max(10, Math.floor(this.ttlMs / 3)));

		const lostError = () => Object.assign(new Error("Lost the account provisioning lock"), { code: "LOCK_LOST" });

		const assertHeld = async () => {
			if (!lost && expired()) lose("lease ran out without confirmation");
			if (!lost) {
				let timer;
				try {
					const owner = await Promise.race([
						this.redisClient.get(key),
						new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Redis did not answer")), this.checkTimeoutMs); })
					]);
					if (owner !== token) lose("owned by someone else or expired");
				} catch (error) {
					lose(error.message);
				} finally {
					clearTimeout(timer);
				}
			}
			if (lost) throw lostError();
		};

		try {
			const result = await lockContext.run({ assertHeld }, () => work({ assertHeld }));
			// A caller may have swallowed a blocked write; do not report success.
			if (lost) throw lostError();
			return result;
		} finally {
			clearInterval(renewal);
			await Promise.race([
				this.redisClient.eval(RELEASE, 1, key, token)
					.catch((error) => console.error("[AccountProvisioningLock] Release failed:", error.message)),
				// The lease expires by itself if Redis is not answering.
				new Promise((resolve) => setTimeout(resolve, this.checkTimeoutMs).unref())
			]);
		}
	}
}
