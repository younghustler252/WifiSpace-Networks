// Real app, MongoDB, Redis, queue and lock. Only the MikroTik connection is faked.
//   MONGO_TEST_URI=mongodb://127.0.0.1:27017/x REDIS_TEST_URL=redis://127.0.0.1:6379/15 npm test
import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const mongoUri = process.env.MONGO_TEST_URI;
// Each integration file flushes its Redis database and files run in parallel,
// so each one takes its own database, counted from the one in REDIS_TEST_URL.
const REDIS_DB_OFFSET = 0;
const redisUrl = process.env.REDIS_TEST_URL && (() => {
	const url = new URL(process.env.REDIS_TEST_URL);
	url.pathname = `/${(Number(url.pathname.slice(1) || 0) + REDIS_DB_OFFSET) % 16}`;
	return url.href;
})();
const skip = mongoUri && redisUrl ? false : "MONGO_TEST_URI and REDIS_TEST_URL are required";

let mongoose, container, asValue, server, base, queue, redis, createWorker, runJob, Sub, Audit, Payment;
let routers = {};
const ids = () => new mongoose.Types.ObjectId();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- fake RouterOS --------------------------------------------------------
let routerGuard;
const fakeClient = {
	log: [],
	hook: null,
	async execute(router, command, params = []) {
		const box = routers[router.host];
		if (!box || box.down) throw new Error("Router unreachable");
		const guard = routerGuard(command, params); // as the real client does
		if (guard) await guard();
		this.log.push({ host: router.host, command, params });
		if (this.hook) await this.hook(router.host, command, params);

		const arg = (key) => params.find((p) => p.startsWith(`=${key}=`) || p.startsWith(`?${key}=`))?.slice(key.length + 2);
		const table = command.startsWith("/ppp/secret") || command.startsWith("/ip/hotspot/user") ? (command.startsWith("/ppp") ? box.ppp : box.hotspot) : null;

		if (command.endsWith("/user/print") || command === "/ppp/secret/print") {
			return table.filter((u) => !arg("name") || u.name === arg("name")).map((u) => ({ ...u }));
		}
		if (command.endsWith("/user/set") || command === "/ppp/secret/set") {
			const user = table.find((u) => u[".id"] === arg(".id"));
			if (arg("disabled") && !box.ignoreDisable) user.disabled = arg("disabled") === "yes" ? "true" : "false";
			return [];
		}
		if (command.endsWith("/user/add") || command === "/ppp/secret/add") {
			table.push({ ".id": `*${table.length + 1}`, name: arg("name"), disabled: "false" });
			return [];
		}
		if (command.endsWith("/active/print")) {
			const name = arg("user") ?? arg("name");
			return box.active.filter((s) => !name || s.user === name).map((s) => ({ ...s }));
		}
		if (command.endsWith("/active/remove")) {
			box.active = box.active.filter((s) => s[".id"] !== arg(".id"));
			return [];
		}
		if (command.endsWith("/remove")) throw new Error(`Unexpected removal: ${command}`);
		return [];
	}
};

before(async () => {
	if (skip) return;
	Object.assign(process.env, {
		NODE_ENV: "test", REDIS_URL: redisUrl,
		JWT_SECRET: "test-secret", JWT_REFRESH_SECRET: "test-refresh", JWT_ACCESS_EXPIRES_IN: "1h",
		CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
		PAYSTACK_SECRET_KEY: "sk_test_x", BREVO_API_KEY: "x", BREVO_SENDER_EMAIL: "a@b.co", BREVO_SENDER_NAME: "x",
		CLOUDINARY_CLOUD_NAME: "x", CLOUDINARY_API_KEY: "x", CLOUDINARY_API_SECRET: "x"
	});
	({ default: mongoose } = await import("mongoose"));
	({ asValue } = await import("awilix"));
	({ routerGuard } = await import("../src/infrastructure/networking/mikrotik/lock-context.js"));
	await mongoose.connect(mongoUri, { dbName: `ws_cancel_${process.pid}_${Date.now()}` });

	({ container } = await import("../src/container/index.js"));
	container.register({ mikrotikClient: asValue(fakeClient) });
	const { default: app } = await import("../src/app.js");
	({ provisioningQueue: queue } = await import("../src/infrastructure/jobs/queues/provisioning.queue.js"));
	({ connection: redis } = await import("../src/infrastructure/jobs/connection.js"));
	({ createProvisioningWorker: createWorker, runProvisioningJob: runJob } = await import("../src/infrastructure/jobs/workers/provision.worker.js"));
	({ default: Sub } = await import("../src/modules/subscription/database/subscription.model.js"));
	({ default: Audit } = await import("../src/modules/audit/database/audit.model.js"));
	({ default: Payment } = await import("../src/modules/payment/database/payment.model.js"));
	await Sub.init();

	server = app.listen(0);
	base = `http://127.0.0.1:${server.address().port}/api/subscriptions/admin`;
});

beforeEach(async () => {
	if (skip) return;
	for (const c of Object.values(mongoose.connection.collections)) await c.deleteMany({});
	await redis.flushdb();
	fakeClient.log = [];
	fakeClient.hook = null;
	routers = {};
});

after(async () => {
	if (!skip) {
		await mongoose.connection.dropDatabase();
		await mongoose.disconnect();
		server.close();
	}
	setTimeout(() => process.exit(process.exitCode ?? 0), 100);
});

// ---- fixtures -------------------------------------------------------------
async function makeUser(role = "superadmin", permissions) {
	const _id = ids();
	await mongoose.model("User").collection.insertOne({
		_id, role, permissions: permissions ?? [], status: "active", isVerified: true,
		firstName: "T", lastName: "U", email: `${_id}@example.test`
	});
	return { id: String(_id), token: container.resolve("tokenService").generateAccessToken({ sub: String(_id), id: String(_id), role }) };
}

async function makeRouter(host) {
	const _id = ids();
	routers[host] = { hotspot: [], ppp: [], active: [], down: false };
	await mongoose.model("Router").collection.insertOne({
		_id, name: host, code: host, host, port: 8728, username: "u", password: "p",
		isEnabled: true, supportedServices: ["hotspot", "pppoe"], status: "online"
	});
	return { id: String(_id), host, box: routers[host] };
}

// A provisioning record is what links a router to an account.
const link = (account, ...linked) => mongoose.connection.collection("routerprovisionings").insertMany(
	linked.map((r) => ({ accountId: new mongoose.Types.ObjectId(account.id), routerId: new mongoose.Types.ObjectId(r.id), status: "synced" }))
);

const addUser = (router, table, name, sessions = 1) => {
	router.box[table].push({ ".id": `*${name}`, name, disabled: "false" });
	for (let i = 0; i < sessions; i++) router.box.active.push({ ".id": `*s${name}${i}`, user: name });
};

async function makeAccount(extra = {}) {
	const _id = ids();
	const wsnId = `WSN${String(_id).slice(-6)}`;
	const owner = await makeUser("customer");
	await mongoose.model("Account").collection.insertOne({
		_id, userId: new mongoose.Types.ObjectId(owner.id), serviceType: "hotspot", wsnId, status: "active", approvalStatus: "approved", devices: [], ...extra
	});
	return { id: String(_id), wsnId };
}

async function makeSub(account, overrides = {}) {
	const doc = await Sub.create({
		accountId: account.id, userId: ids(), planId: ids(), status: "active", totalAmount: 1000,
		startsAt: new Date(Date.now() - 86400000), expiresAt: new Date(Date.now() + 86400000 * 20),
		planSnapshot: { name: "Plan", price: 1000, serviceType: "hotspot", durationValue: 30, durationUnit: "days", mikrotikProfile: "default" },
		...overrides
	});
	return String(doc._id);
}

async function api(user, method, path, body) {
	const res = await fetch(base + path, {
		method, headers: { "content-type": "application/json", ...(user && { authorization: `Bearer ${user.token}` }) },
		body: body && JSON.stringify(body)
	});
	return { status: res.status, body: await res.json().catch(() => null) };
}
const cancel = (user, id, extra = {}) => api(user, "PATCH", `/${id}/cancel`, { reason: "Created by mistake", ...extra });
const waiting = () => queue.getJobs(["waiting", "delayed", "prioritized"]);
const read = (id) => Sub.findById(id).lean();

// Runs queued jobs through the real job runner, one attempt each.
async function drain({ final = false } = {}) {
	const errors = [];
	for (const job of await waiting()) {
		const data = job.data;
		await job.remove();
		await runJob({ data, attemptsMade: final ? 5 : 0, opts: { attempts: 6 } }, container).catch((e) => errors.push(e.message));
	}
	return errors;
}

const t = (name, fn) => test(name, { skip }, fn);

// ---- authorization and input ----------------------------------------------
t("only a superadmin holding subscription:cancel can cancel or retry", async () => {
	const account = await makeAccount();
	const id = await makeSub(account);
	const staff = await makeUser("staff");
	const grantedStaff = await makeUser("staff", ["subscription:cancel"]);
	const limitedAdmin = await makeUser("superadmin", ["payment:read"]);

	assert.equal((await cancel(null, id)).status, 401);
	for (const user of [staff, grantedStaff, limitedAdmin, await makeUser("customer")]) {
		assert.equal((await cancel(user, id)).status, 403);
		assert.equal((await api(user, "POST", `/${id}/retry-disconnect`)).status, 403);
	}
	assert.equal((await read(id)).status, "active");
	assert.equal((await cancel(await makeUser(), id)).status, 200);
});

t("a cancellation reason is required", async () => {
	const admin = await makeUser();
	const id = await makeSub(await makeAccount());
	for (const body of [{}, { reason: "" }, { reason: "   " }]) {
		assert.equal((await api(admin, "PATCH", `/${id}/cancel`, body)).status, 400);
	}
	assert.equal((await read(id)).status, "active");
	assert.equal((await waiting()).length, 0);
});

t("force expire still works without a reason", async () => {
	const id = await makeSub(await makeAccount());
	assert.equal((await api(await makeUser("staff"), "PATCH", `/${id}/force-expire`, {})).status, 200);
	assert.equal((await read(id)).status, "expired");
});

// ---- cancellation, history, money ------------------------------------------
t("cancel is immediate, keeps history and audit, and leaves money alone", async () => {
	const admin = await makeUser();
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId, 2);
	await link(account, router);
	const id = await makeSub(account, { autoRenewEnabled: true });
	const paymentId = ids();
	await Payment.collection.insertOne({ _id: paymentId, subscriptionId: id, accountId: account.id, status: "successful", amount: { total: 1000 }, idempotencyKey: "k1" });
	const before = await Payment.findById(paymentId).lean();

	const res = await cancel(admin, id);
	assert.equal(res.status, 200);
	assert.equal(res.body.data.status, "canceled");
	assert.equal(res.body.data.disconnection.status, "pending", "queued is not reported as disconnected");

	const sub = await read(id);
	assert.ok(sub.expiresAt <= new Date());
	assert.equal(sub.autoRenewEnabled, false);
	const event = sub.events.at(-1);
	assert.equal(event.type, "canceled");
	assert.equal(event.metadata.reason, "Created by mistake");
	assert.equal(event.metadata.actorId, admin.id);
	assert.equal(event.metadata.previousStatus, "active");
	assert.ok(event.metadata.previousExpiresAt);

	assert.deepEqual(await drain(), []);
	assert.equal((await read(id)).disconnection.status, "succeeded");
	assert.equal(router.box.hotspot.length, 1, "router user preserved");
	assert.equal(router.box.hotspot[0].disabled, "true");
	assert.equal(router.box.active.length, 0, "all sessions dropped");

	const logs = await Audit.find({ entityId: id }).sort({ createdAt: 1 }).lean();
	assert.deepEqual(logs.map((l) => l.action), ["SUBSCRIPTION_CANCELED", "SUBSCRIPTION_DISCONNECT_SUCCEEDED"]);
	assert.equal(String(logs[0].actorId), admin.id);
	assert.equal(logs[0].oldValue.status, "active");
	assert.equal(logs[0].newValue.reason, "Created by mistake");
	assert.equal(logs[1].actorType, "system");

	assert.deepEqual(await Payment.findById(paymentId).lean(), before);
	assert.equal(await mongoose.connection.collection("wallettransactions").countDocuments(), 0);
	assert.equal((await cancel(admin, id, { reason: "Trying again" })).status, 400, "cannot cancel twice");
});

t("the real BullMQ worker completes a disconnection", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const id = await makeSub(account);
	await cancel(await makeUser(), id);

	const worker = createWorker();
	for (let i = 0; i < 100 && (await read(id)).disconnection.status === "pending"; i++) await sleep(50);
	await worker.close();
	assert.equal((await read(id)).disconnection.status, "succeeded");
});

t("expired: needs confirmation, then no network work", async () => {
	const admin = await makeUser();
	const expiresAt = new Date(Date.now() - 86400000);
	const id = await makeSub(await makeAccount(), { status: "expired", expiresAt });

	assert.equal((await cancel(admin, id)).status, 400);
	assert.equal((await cancel(admin, id, { confirmMistake: true })).status, 200);
	const sub = await read(id);
	assert.equal(sub.status, "canceled");
	assert.equal(sub.expiresAt.getTime(), expiresAt.getTime(), "expiry history preserved");
	assert.equal(sub.disconnection.status, "not_required");
	assert.equal((await waiting()).length, 0);
	assert.equal(fakeClient.log.length, 0);
});

t("pending: cancelled without network work", async () => {
	const id = await makeSub(await makeAccount(), { status: "pending", expiresAt: null, startsAt: null });
	assert.equal((await cancel(await makeUser(), id)).status, 200);
	assert.equal((await read(id)).disconnection.status, "not_required");
});

// ---- overlapping subscriptions ---------------------------------------------
t("cancelling an older subscription never touches the active one's access", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const old = await makeSub(account, { status: "suspended" });
	const current = await makeSub(account);

	await cancel(await makeUser(), old);
	assert.equal((await read(old)).disconnection.status, "not_required");
	assert.equal((await waiting()).length, 0);
	assert.equal((await read(current)).status, "active");
	assert.equal(router.box.hotspot[0].disabled, "false");
});

t("a delayed job leaves a newer subscription connected", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const old = await makeSub(account);
	await cancel(await makeUser(), old);
	await makeSub(account);

	await drain();
	assert.equal((await read(old)).disconnection.status, "not_required");
	assert.equal(router.box.hotspot[0].disabled, "false");
	assert.equal(router.box.active.length, 1);
});

t("a purchase landing mid-disconnect gets its access restored", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const old = await makeSub(account);
	await cancel(await makeUser(), old);

	fakeClient.hook = async (host, command, params) => {
		if (!params.includes("=disabled=yes")) return;
		fakeClient.hook = null;
		await makeSub(account);
	};
	await drain();
	assert.equal((await read(old)).disconnection.status, "not_required");
	await drain(); // the queued re-activation
	assert.equal(router.box.hotspot[0].disabled, "false");
});

t("a late activation job cannot re-enable a canceled subscription", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const id = await makeSub(account);
	// As the activation job would: loaded while still active.
	const stale = await container.resolve("subscriptionRepository").findById(id);
	await cancel(await makeUser(), id);
	await drain();

	const manager = container.resolve("mikrotikManager");
	for (const action of ["provision", "resume"]) {
		assert.equal((await manager[action](stale, { routerId: router.id })).skipped, "not_entitled");
	}
	assert.equal(router.box.hotspot[0].disabled, "true");
});

t("activation waits for a running disconnection, then wins", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const old = await makeSub(account);
	await cancel(await makeUser(), old);

	let activation;
	const order = [];
	fakeClient.hook = async (host, command, params) => {
		const change = params.find((p) => p.startsWith("=disabled="));
		if (change) order.push(change);
		if (change !== "=disabled=yes" || activation) return;
		const fresh = await container.resolve("subscriptionRepository").findById(await makeSub(account));
		activation = container.resolve("mikrotikManager").provision(fresh, { routerId: router.id });
		await sleep(400);
		assert.deepEqual(order, ["=disabled=yes"], "activation must not run while the lock is held");
	};
	await drain();
	await activation;
	assert.equal(router.box.hotspot[0].disabled, "false");
});

// ---- the lock --------------------------------------------------------------
t("the lock is exclusive, owner-checked, renewed and released on error", async () => {
	const lock = container.resolve("accountProvisioningLock");
	const { ttlMs, waitMs, pollMs } = lock;
	try {
		Object.assign(lock, { ttlMs: 150, waitMs: 100, pollMs: 10 });
		await lock.withLock("a", async () => {
			await sleep(400); // longer than the lease, so it must be renewed
			await assert.rejects(lock.withLock("a", async () => {}), /still running/);
		});
		await assert.rejects(lock.withLock("a", async () => { throw new Error("boom"); }), /boom/);
		assert.equal(await redis.get(lock.keyFor("a")), null);

		await assert.rejects(lock.withLock("a", async ({ assertHeld }) => {
			await redis.set(lock.keyFor("a"), "someone-else");
			await assert.rejects(assertHeld(), /Lost/);
		}), /Lost/);
		assert.equal(await redis.get(lock.keyFor("a")), "someone-else", "another owner's lock is not released");
	} finally {
		Object.assign(lock, { ttlMs, waitMs, pollMs });
	}
});

// ---- provisioning failures -------------------------------------------------
t("unreachable router stays pending, then failed, and can be retried", async () => {
	const admin = await makeUser();
	const up = await makeRouter("up");
	const down = await makeRouter("down");
	const account = await makeAccount();
	addUser(up, "hotspot", account.wsnId);
	addUser(down, "hotspot", account.wsnId);
	await link(account, up, down);
	down.box.down = true;
	const id = await makeSub(account);
	await cancel(admin, id);
	const staleJob = (await waiting())[0].data;

	assert.equal((await drain()).length, 1, "throws so BullMQ retries");
	let sub = await read(id);
	assert.equal(sub.disconnection.status, "pending");
	assert.equal(up.box.hotspot[0].disabled, "true", "reachable router is still handled");

	await runJob({ data: staleJob, attemptsMade: 5, opts: { attempts: 6 } }, container).catch(() => {});
	sub = await read(id);
	assert.equal(sub.disconnection.status, "failed");
	assert.deepEqual(sub.disconnection.routers.map((r) => r.outcome).sort(), ["disabled", "failed"]);

	down.box.down = false;
	assert.equal((await api(admin, "POST", `/${id}/retry-disconnect`)).status, 200);
	assert.equal((await runJob({ data: staleJob, attemptsMade: 0, opts: {} }, container)).skipped, "superseded_request");
	await drain();
	assert.equal((await read(id)).disconnection.status, "succeeded");
	assert.equal(down.box.hotspot[0].disabled, "true");
	await redis.flushdb(); // clear the duplicate-request guard
	assert.equal((await api(admin, "POST", `/${id}/retry-disconnect`)).status, 400);
	assert.ok(await Audit.exists({ entityId: id, action: "SUBSCRIPTION_DISCONNECT_FAILED" }));
	assert.ok(await Audit.exists({ entityId: id, action: "SUBSCRIPTION_DISCONNECT_RETRY_REQUESTED" }));
});

t("the real worker marks failure on its last attempt", async () => {
	const router = await makeRouter("r1");
	router.box.down = true;
	const account = await makeAccount();
	await link(account, router);
	const id = await makeSub(account);
	await cancel(await makeUser(), id);
	const [job] = await waiting();
	await job.remove();
	await queue.add(job.name, job.data, { attempts: 2, backoff: { type: "fixed", delay: 100 } });

	const worker = createWorker();
	for (let i = 0; i < 100 && (await read(id)).disconnection.status !== "failed"; i++) await sleep(50);
	await worker.close();
	assert.equal((await read(id)).disconnection.status, "failed");
});

t("a router that does not actually disable the user is a failure", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	router.box.ignoreDisable = true;
	const id = await makeSub(account);
	await cancel(await makeUser(), id);
	await drain({ final: true });
	assert.equal((await read(id)).disconnection.status, "failed");
});

t("no matching wsnId anywhere goes to manual review and changes nothing", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", `${account.wsnId}X`);
	await link(account, router);
	const id = await makeSub(account);
	await cancel(await makeUser(), id);
	await drain();
	assert.equal((await read(id)).disconnection.status, "manual_review");
	assert.ok(fakeClient.log.every((c) => c.command.endsWith("/print")));
	assert.equal(router.box.active.length, 1);
});

t("a queueing failure is visible and retryable", async () => {
	const id = await makeSub(await makeAccount());
	const add = queue.add;
	queue.add = async () => { throw new Error("redis down"); };
	try {
		const res = await cancel(await makeUser(), id);
		assert.equal(res.body.data.status, "canceled");
		assert.equal(res.body.data.disconnection.status, "failed");
	} finally {
		queue.add = add;
	}
});

t("PPPoE accounts have the PPP secret disabled, not removed", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount({ serviceType: "pppoe", accessMethod: "ppp", routerId: new mongoose.Types.ObjectId(router.id) });
	router.box.ppp.push({ ".id": "*1", name: account.wsnId, disabled: "false" });
	router.box.active.push({ ".id": "*a", user: account.wsnId });
	const id = await makeSub(account);
	await cancel(await makeUser(), id);
	await drain();
	assert.equal((await read(id)).disconnection.status, "succeeded");
	assert.deepEqual(router.box.ppp, [{ ".id": "*1", name: account.wsnId, disabled: "true" }]);
});

// ---- stale writers ---------------------------------------------------------
t("a stale copy cannot reopen a canceled subscription", async () => {
	const repo = container.resolve("subscriptionRepository");
	const id = await makeSub(await makeAccount());
	const stale = await repo.findById(id);
	await cancel(await makeUser(), id);

	await assert.rejects(repo.update(id, stale), /canceled/);
	await repo.update(id, { mikrotikStatus: "synced" });
	const sub = await read(id);
	assert.equal(sub.status, "canceled");
	assert.equal(sub.disconnection.status, "pending", "stale writes leave disconnection status alone");
});

t("a payment applied during a cancellation creates a new subscription", async () => {
	const repo = container.resolve("subscriptionRepository");
	const account = await makeAccount();
	const old = await makeSub(account);
	const stale = await repo.findById(old);
	await cancel(await makeUser(), old);

	let reads = 0;
	const { ProcessSuccessfulPayment } = await import("../src/modules/payment/usecases/system/process-successful-payment.usecase.js");
	const proxy = Object.create(repo);
	proxy.findCurrentByAccountId = async (accountId) => (reads++ === 0 ? stale : repo.findCurrentByAccountId(accountId));
	const processor = new ProcessSuccessfulPayment({ subscriptionRepository: proxy });
	processor._applyToSubscription = (subscription) => {
		if (subscription.status === "pending") subscription.activate({ paymentId: ids() });
	};

	const plan = { toSnapshot: () => stale.planSnapshot };
	const fresh = await processor._saveSubscription({ accountId: account.id, userId: String(ids()), planId: String(ids()), cycles: 1, totalAmount: 1000, id: String(ids()) }, plan)
		.catch((error) => {
			assert.equal(error.code, "SUBSCRIPTION_CANCELED");
			return processor._saveSubscription({ accountId: account.id, userId: String(ids()), planId: String(ids()), cycles: 1, totalAmount: 1000, id: String(ids()) }, plan);
		});
	assert.notEqual(fresh.id, old);
	assert.equal((await read(old)).status, "canceled");
});

// ---- router discovery ------------------------------------------------------
t("an assigned hotspot router is checked without a provisioning record", async () => {
	const router = await makeRouter("assigned");
	await mongoose.model("Router").collection.updateOne({ host: "assigned" }, { $set: { isEnabled: false } });
	const account = await makeAccount({ routerId: new mongoose.Types.ObjectId(router.id) });
	addUser(router, "hotspot", account.wsnId);
	const id = await makeSub(account);
	await cancel(await makeUser(), id);
	await drain();
	assert.equal((await read(id)).disconnection.status, "succeeded");
	assert.equal(router.box.hotspot[0].disabled, "true");
});

t("unlinked routers are never contacted, whatever services they list", async () => {
	const router = await makeRouter("r1");
	const other = await makeRouter("unlinked");
	other.box.down = true;
	await mongoose.model("Router").collection.updateOne({ host: "unlinked" }, { $set: { supportedServices: [] } });
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const id = await makeSub(account);
	await cancel(await makeUser(), id);
	assert.deepEqual(await drain(), []);
	assert.equal((await read(id)).disconnection.status, "succeeded");
	assert.ok(fakeClient.log.every((c) => c.host === "r1"));
});

t("no linked router means manual review without contacting any", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	const id = await makeSub(account);
	await cancel(await makeUser(), id);
	await drain();
	assert.equal((await read(id)).disconnection.status, "manual_review");
	assert.equal(fakeClient.log.length, 0);
});

t("a hotspot session links a router", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await mongoose.connection.collection("hotspotsessions").insertOne({
		accountId: new mongoose.Types.ObjectId(account.id), routerId: new mongoose.Types.ObjectId(router.id), macAddress: "AA:BB:CC:DD:EE:01"
	});
	const id = await makeSub(account);
	await cancel(await makeUser(), id);
	await drain();
	assert.equal((await read(id)).disconnection.status, "succeeded");
});

// ---- restoration -----------------------------------------------------------
t("a failed restoration stays visible and succeeds on retry", async () => {
	const admin = await makeUser();
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const old = await makeSub(account);
	await cancel(admin, old);

	// A purchase lands mid-disconnect and the router then goes away.
	fakeClient.hook = async (host, command, params) => {
		if (params.includes("=disabled=yes")) await makeSub(account);
		if (params.includes("=disabled=no")) throw new Error("link dropped");
	};
	await drain({ final: true });
	let sub = await read(old);
	assert.equal(sub.disconnection.status, "restore_failed");
	assert.equal(sub.disconnection.routers[0].touched, true);
	assert.equal(router.box.hotspot[0].disabled, "true");

	fakeClient.hook = null;
	assert.equal((await api(admin, "POST", `/${old}/retry-disconnect`)).status, 200);
	await drain();
	sub = await read(old);
	assert.equal(sub.disconnection.status, "not_required");
	assert.equal(sub.disconnection.routers[0].outcome, "restored");
	assert.equal(router.box.hotspot[0].disabled, "false");
});

// ---- losing the lock -------------------------------------------------------
t("a failed or hanging renewal blocks further router writes", async () => {
	const { MikrotikClient } = await import("../src/infrastructure/networking/mikrotik/mikrotik.client.js");
	const lock = container.resolve("accountProvisioningLock");
	const settings = { ttlMs: lock.ttlMs, checkTimeoutMs: lock.checkTimeoutMs };
	const realEval = redis.eval.bind(redis);
	const client = new MikrotikClient();
	const sent = [];
	client.connections.set("h:8728", { write: async (command) => { sent.push(command); return []; } });
	const write = () => client.execute({ host: "h" }, "/ip/hotspot/user/set", []);

	try {
		Object.assign(lock, { ttlMs: 150, checkTimeoutMs: 50 });
		for (const renewal of [() => Promise.reject(new Error("down")), () => new Promise(() => {})]) {
			sent.length = 0;
			redis.eval = (script, ...args) => (script.includes("pexpire") ? renewal() : realEval(script, ...args));
			await assert.rejects(lock.withLock("b", async () => {
				await write();
				await sleep(300);
				await assert.rejects(write(), /Lost/);
				await client.execute({ host: "h" }, "/ip/hotspot/user/print", []); // reads are allowed
			}), /Lost/, "a swallowed write error still fails the operation");
			assert.deepEqual(sent, ["/ip/hotspot/user/set", "/ip/hotspot/user/print"]);
		}
	} finally {
		redis.eval = realEval;
		Object.assign(lock, settings);
		await redis.del(lock.keyFor("b"));
	}
});

// ---- restoration races -----------------------------------------------------
async function purchaseMidDisconnect(onEnable) {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const old = await makeSub(account);
	await cancel(await makeUser(), old);
	let newer;
	fakeClient.hook = async (host, command, params) => {
		if (params.includes("=disabled=yes") && !newer) newer = await makeSub(account);
		if (params.includes("=disabled=no")) await onEnable(newer);
	};
	return { router, old, newer: () => newer };
}

t("canceling the newer subscription waits for a running restoration", async () => {
	const admin = await makeUser();
	let second;
	let status;
	const { router, old, newer } = await purchaseMidDisconnect(async (id) => {
		second = cancel(admin, id);
		await sleep(400);
		status = (await read(id)).status;
	});
	await drain();
	assert.equal(status, "active", "not canceled while the lock is held");
	assert.equal((await second).status, 200);
	await drain();
	assert.equal(router.box.hotspot[0].disabled, "true");
	assert.equal((await read(newer())).disconnection.status, "succeeded");
	assert.equal((await read(old)).disconnection.status, "not_required");
});

t("access is taken back if the entitlement ends during the enable", async () => {
	const { router, old } = await purchaseMidDisconnect((id) => Sub.updateOne({ _id: id }, { status: "expired" }));
	await drain();
	assert.equal(router.box.hotspot[0].disabled, "true");
	assert.equal((await read(old)).disconnection.status, "succeeded");
});

t("nothing is enabled if the entitlement ends before the enable", async () => {
	const { router, old, newer } = await purchaseMidDisconnect(async () => {});
	const repo = container.resolve("subscriptionRepository");
	const lookup = repo.findByAccountId;
	let lookups = 0;
	// Let the restore begin, then expire the newer one just before the enable.
	repo.findByAccountId = async function (accountId) {
		if (newer() && ++lookups === 2) await Sub.updateOne({ _id: newer() }, { status: "expired" });
		return lookup.call(this, accountId);
	};
	try {
		await drain();
	} finally {
		repo.findByAccountId = lookup;
	}
	assert.ok(!fakeClient.log.some((c) => c.params.includes("=disabled=no")), "no enable was sent");
	assert.equal(router.box.hotspot[0].disabled, "true");
	assert.equal((await read(old)).disconnection.status, "succeeded");
});

t("a busy lock rejects the cancellation and changes nothing", async () => {
	const account = await makeAccount();
	const id = await makeSub(account);
	const admin = await makeUser();
	const lock = container.resolve("accountProvisioningLock");
	await redis.set(lock.keyFor(account.id), "other", "PX", 20000);
	assert.equal((await cancel(admin, id)).status, 409);
	assert.equal((await read(id)).status, "active");
});

// ---- account suspension ----------------------------------------------------
const suspend = (accountId) => mongoose.connection.collection("accounts")
	.updateOne({ _id: new mongoose.Types.ObjectId(accountId) }, { $set: { status: "suspended" } });
const accountOf = async (subId) => String((await read(subId)).accountId);

t("a suspended account is disconnected even with another subscription", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const old = await makeSub(account, { status: "suspended" });
	await makeSub(account);
	await suspend(account.id);
	await cancel(await makeUser(), old);
	await drain();
	assert.equal((await read(old)).disconnection.status, "succeeded");
	assert.equal(router.box.hotspot[0].disabled, "true");
});

t("suspension during the enable takes access back", async () => {
	const { router, old } = await purchaseMidDisconnect(async (id) => suspend(await accountOf(id)));
	await drain();
	assert.ok(fakeClient.log.some((c) => c.params.includes("=disabled=no")), "the enable was attempted");
	assert.equal(router.box.hotspot[0].disabled, "true");
	assert.equal((await read(old)).disconnection.status, "succeeded");
});

t("suspension just after a router was left enabled still disables it", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const old = await makeSub(account);
	await cancel(await makeUser(), old);

	const repo = container.resolve("subscriptionRepository");
	const lookup = repo.findByAccountId;
	let calls = 0;
	// A purchase appears before the disable; the account is suspended right after that check.
	repo.findByAccountId = async function (accountId) {
		calls++;
		if (calls === 2) await makeSub(account);
		const found = await lookup.call(this, accountId);
		if (calls === 2) await suspend(account.id);
		return found;
	};
	try {
		await drain();
	} finally {
		repo.findByAccountId = lookup;
	}
	assert.equal(router.box.hotspot[0].disabled, "true");
	assert.equal(router.box.active.length, 0);
	assert.equal((await read(old)).disconnection.status, "succeeded");
});

// ---- account suspend, pause and resume -------------------------------------
const useCase = (name, accountId) => container.createScope().resolve(name).execute({ actorId: String(ids()), accountId });
const runSuspendJobs = async () => {
	for (const job of await waiting()) {
		const data = job.data;
		await job.remove();
		await runJob({ data, attemptsMade: 0, opts: {} }, container);
	}
};
async function connected() {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	const sub = await makeSub(account);
	const load = () => container.resolve("subscriptionRepository").findById(sub);
	return { router, account, sub, load, manager: container.resolve("mikrotikManager"), user: router.box.hotspot[0] };
}

for (const [name, status] of [["suspendAccount", "suspended"], ["pauseAccount", "paused"]]) {
	t(`${status}: disconnects, cannot be re-enabled, and resume restores`, async () => {
		const { router, account, load, manager, user } = await connected();
		await useCase(name, account.id);
		await runSuspendJobs();
		assert.equal(user.disabled, "true");

		// Payment, renewal and delayed jobs all end up here.
		const subscription = await load();
		for (const action of ["provision", "resume"]) {
			assert.equal((await manager[action](subscription, { routerId: router.id })).skipped, "not_entitled");
		}
		assert.equal(user.disabled, "true");

		await useCase("resumeAccount", account.id);
		await runSuspendJobs();
		assert.equal(user.disabled, "false");
	});
}

t("a suspend job overtaken by resumption does nothing", async () => {
	const { account, user } = await connected();
	await useCase("suspendAccount", account.id);
	await useCase("resumeAccount", account.id);
	await runSuspendJobs();
	assert.equal(user.disabled, "false");
});

t("an old expiry job does not cut a newer subscription", async () => {
	const { router, account, sub, load, manager, user } = await connected();
	await Sub.updateOne({ _id: sub }, { status: "expired" });
	await makeSub(account);
	assert.equal((await manager.suspend(await load(), { routerId: router.id })).skipped, "superseded");
	assert.equal(user.disabled, "false");
});

t("suspend and status changes wait for the account lock", async () => {
	const { router, account, load, manager, user } = await connected();
	const lock = container.resolve("accountProvisioningLock");
	const subscription = await load();
	await Sub.updateOne({ _id: subscription.id }, { status: "suspended" });
	await redis.set(lock.keyFor(account.id), "other", "PX", 700);

	const suspension = manager.suspend(subscription, { routerId: router.id });
	const statusChange = useCase("pauseAccount", account.id);
	await sleep(300);
	assert.equal(user.disabled, "false");
	assert.equal((await mongoose.connection.collection("accounts").findOne({ wsnId: account.wsnId })).status, "active");
	await Promise.all([suspension, statusChange]);
	assert.equal(user.disabled, "true");
});

t("status is rechecked right before the enable command", async () => {
	const { router, account, load, manager, user } = await connected();
	user.disabled = "true";
	fakeClient.hook = async (host, command) => { if (command.endsWith("/user/set")) await suspend(account.id); };
	const result = await manager.provision(await load(), { routerId: router.id });
	assert.equal(result.skipped, "not_entitled");
	assert.equal(user.disabled, "true");
});

// ---- termination and deletion ----------------------------------------------
const run = (name, accountId, extra = {}) => container.createScope().resolve(name).execute({ actorId: String(ids()), accountId, confirmEndActiveSubscription: true, ...extra });
const rawAccount = (id) => mongoose.connection.collection("accounts").findOne({ _id: new mongoose.Types.ObjectId(id) });
const assertStaysOff = async ({ router, load, manager, user }) => {
	const subscription = await load();
	for (const action of ["provision", "resume"]) {
		assert.equal((await manager[action](subscription, { routerId: router.id })).skipped, "not_entitled");
	}
	assert.equal((await manager.moveRouter(subscription, { fromRouterId: router.id })).skipped, "superseded");
	assert.equal(user.disabled, "true");
	assert.equal(router.box.hotspot.length, 1, "router user preserved");
};

t("terminate disables, keeps the user, and is final", async () => {
	const setup = await connected();
	await run("terminateAccount", setup.account.id);
	assert.equal(setup.router.box.active.length, 0);
	await assertStaysOff(setup);
	for (const name of ["resumeAccount", "suspendAccount", "pauseAccount"]) {
		await assert.rejects(run(name, setup.account.id), /terminated/);
	}
	assert.ok(await Audit.exists({ entityId: setup.account.id, action: "ACCOUNT_TERMINATED" }));
});

t("delete disables before soft-deleting", async () => {
	const setup = await connected();
	await run("deleteAccount", setup.account.id);
	assert.ok((await rawAccount(setup.account.id)).deletedAt);
	await assertStaysOff(setup);
	assert.ok(await Audit.exists({ entityId: setup.account.id, action: "ACCOUNT_DELETED" }));
});

t("an unreachable router blocks deletion until it can be confirmed", async () => {
	const { router, account, user } = await connected();
	router.box.down = true;
	await assert.rejects(run("deleteAccount", account.id), /not deleted/);
	let stored = await rawAccount(account.id);
	assert.equal(stored.status, "terminated");
	assert.ok(!stored.deletedAt);
	await assert.rejects(run("terminateAccount", account.id), /not confirmed/);

	router.box.down = false;
	await run("deleteAccount", account.id);
	stored = await rawAccount(account.id);
	assert.ok(stored.deletedAt);
	assert.equal(user.disabled, "true");
});

t("an unlocatable user needs a manual check; a never-activated account does not", async () => {
	const used = await makeAccount();
	await makeSub(used);
	await assert.rejects(run("deleteAccount", used.id), /No router is linked/);
	await run("deleteAccount", used.id, { manualRouterCheck: true });
	assert.ok((await rawAccount(used.id)).deletedAt);

	const unused = await makeAccount();
	await run("deleteAccount", unused.id);
	assert.ok((await rawAccount(unused.id)).deletedAt);
});

t("termination waits for the account lock", async () => {
	const { account, user } = await connected();
	const lock = container.resolve("accountProvisioningLock");
	await redis.set(lock.keyFor(account.id), "other", "PX", 700);
	const termination = run("terminateAccount", account.id);
	await sleep(300);
	assert.equal(user.disabled, "false");
	assert.equal((await rawAccount(account.id)).status, "active");
	await termination;
	assert.equal(user.disabled, "true");
});
