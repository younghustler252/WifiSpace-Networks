import crypto from "crypto";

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
	}

	keyFor(accountId) {
		return `lock:provisioning:account:${accountId}`;
	}

	async withLock(accountId, work) {
		if (!accountId) throw new Error("accountId is required to lock provisioning");

		const key = this.keyFor(accountId);
		const token = crypto.randomUUID();
		const deadline = Date.now() + this.waitMs;

		while (!(await this.redisClient.set(key, token, "PX", this.ttlMs, "NX"))) {
			if (Date.now() >= deadline) throw new Error("Another network operation is still running for this account");
			await sleep(this.pollMs);
		}

		let lost = false;
		const renewal = setInterval(() => {
			this.redisClient.eval(RENEW, 1, key, token, this.ttlMs)
				.then((renewed) => { if (!renewed) lost = true; })
				.catch((error) => console.error("[AccountProvisioningLock] Renewal failed:", error.message));
		}, Math.max(10, Math.floor(this.ttlMs / 3)));

		const assertHeld = async () => {
			if (lost || (await this.redisClient.get(key)) !== token) {
				throw new Error("Lost the account provisioning lock");
			}
		};

		try {
			return await work({ assertHeld });
		} finally {
			clearInterval(renewal);
			await this.redisClient.eval(RELEASE, 1, key, token)
				.catch((error) => console.error("[AccountProvisioningLock] Release failed:", error.message));
		}
	}
}
