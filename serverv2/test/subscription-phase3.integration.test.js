// Phase 3: admin create, extend and payment processing. Same setup as the cancellation tests.
//   MONGO_TEST_URI=mongodb://127.0.0.1:27017/x REDIS_TEST_URL=redis://127.0.0.1:6379/15 npm test
import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const mongoUri = process.env.MONGO_TEST_URI;
// Each integration file flushes its Redis database and files run in parallel,
// so each one takes its own database, counted from the one in REDIS_TEST_URL.
const REDIS_DB_OFFSET = 1;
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
	await mongoose.connect(mongoUri, { dbName: `ws_phase3_${process.pid}_${Date.now()}` });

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

const DAY = 86400000;
const inDays = (date) => Math.round((new Date(date) - Date.now()) / DAY);
const withGrace = { name: "Plan", price: 1000, serviceType: "hotspot", durationValue: 30, durationUnit: "days", gracePeriodDays: 2 };
const extend = (admin, id, days) => api(admin, "PATCH", `/${id}/extend`, { days, reason: "test" });
async function makePlan() {
	const _id = ids();
	await mongoose.model("Plan").collection.insertOne({ _id, name: "Daily", serviceType: "hotspot", price: 1000, durationValue: 30, durationUnit: "days", isActive: true, mikrotikProfile: "default", gracePeriodDays: 2 });
	return String(_id);
}

// ---- admin create ----------------------------------------------------------
t("admin create returns the subscription and its provisioning state", async () => {
	const account = await makeAccount();
	const res = await api(await makeUser(), "POST", "", { accountId: account.id, planId: await makePlan(), activateImmediately: true });
	assert.equal(res.status, 201);
	assert.equal(res.body.data.status, "active");
	assert.ok(res.body.data.id);
	assert.equal(res.body.data.provisioning.status, "awaiting_device");
});

// ---- extend ----------------------------------------------------------------
t("extending moves the grace date, so the expiry job keeps the added days", async () => {
	const id = await makeSub(await makeAccount(), { planSnapshot: withGrace, expiresAt: new Date(Date.now() + DAY), graceEndsAt: new Date(Date.now() + 3 * DAY) });
	assert.equal((await extend(await makeUser(), id, 10)).status, 200);
	const sub = await read(id);
	assert.equal(inDays(sub.expiresAt), 11);
	assert.equal(inDays(sub.graceEndsAt), 13);
	const due = await container.resolve("subscriptionRepository").findDueForExpiry(new Date(Date.now() + 4 * DAY));
	assert.equal(due.length, 0);
});

t("a suspended subscription keeps its time; pending and canceled are refused", async () => {
	const admin = await makeUser();
	const suspended = await makeSub(await makeAccount(), { status: "suspended" });
	assert.equal((await extend(admin, suspended, 5)).status, 200);
	assert.equal(inDays((await read(suspended)).expiresAt), 25);
	for (const status of ["pending", "canceled"]) {
		const id = await makeSub(await makeAccount(), { status, expiresAt: null });
		assert.equal((await extend(admin, id, 5)).status, 400);
		assert.equal((await read(id)).expiresAt, null);
	}
});

t("reactivating reconnects, and a delayed expiry disconnection is ignored", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	await link(account, router);
	router.box.hotspot[0].disabled = "true";
	const id = await makeSub(account, { status: "expired", expiresAt: new Date(Date.now() - DAY) });

	const res = await extend(await makeUser(), id, 7);
	assert.equal(res.body.data.status, "active");
	await drain();
	assert.equal(router.box.hotspot[0].disabled, "false");

	const sub = await container.resolve("subscriptionRepository").findById(id);
	const result = await container.resolve("mikrotikManager").suspend(sub, { routerId: router.id, dueToExpiry: true });
	assert.equal(result.skipped, "superseded");
});

t("cannot reactivate beside another current subscription", async () => {
	const account = await makeAccount();
	const old = await makeSub(account, { status: "expired", expiresAt: new Date(Date.now() - DAY) });
	await makeSub(account);
	assert.equal((await extend(await makeUser(), old, 7)).status, 409);
	assert.equal((await read(old)).status, "expired");
});

t("the expiry job cannot overwrite a newer extension", async () => {
	const id = await makeSub(await makeAccount(), { expiresAt: new Date(Date.now() - DAY) });
	const repo = container.resolve("subscriptionRepository");
	const stale = await repo.findDueForExpiry();
	await extend(await makeUser(), id, 10);
	const due = repo.findDueForExpiry;
	repo.findDueForExpiry = async () => stale;
	try {
		assert.equal((await container.createScope().resolve("expireSubscriptions").execute()).expiredCount, 0);
	} finally {
		repo.findDueForExpiry = due;
	}
	const sub = await read(id);
	assert.equal(sub.status, "active");
	assert.equal(inDays(sub.expiresAt), 10);
});

// ---- payment processing ----------------------------------------------------
const paymentsRepo = () => container.resolve("paymentRepository");
const processor = () => container.createScope().resolve("processSuccessfulPayment");
const stored = (id) => Payment.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });

async function makePayment(account, planId, actionType = "renewal", extra = {}) {
	const _id = ids();
	const owner = await mongoose.model("Account").collection.findOne({ _id: new mongoose.Types.ObjectId(account.id) });
	await Payment.collection.insertOne({
		_id, userId: owner.userId, accountId: owner._id, planId: new mongoose.Types.ObjectId(planId), actionType,
		amount: { total: 1000, base: 1000, discount: 0 }, cycles: 1, currency: "NGN", gateway: "cash", paymentChannel: "cash",
		gatewayReference: `T-${_id}`, idempotencyKey: String(_id), status: "pending", businessProcessed: false, metadata: {}, ...extra
	});
	return String(_id);
}
const process_ = async (id) => processor().execute({ payment: await paymentsRepo().findById(id) });
async function renewable(days = 10) {
	const account = await makeAccount();
	const sub = await makeSub(account, { expiresAt: new Date(Date.now() + days * DAY) });
	return { account, sub, planId: await makePlan() };
}

t("one payment processed concurrently is applied once", async () => {
	const { account, sub, planId } = await renewable();
	const id = await makePayment(account, planId);
	const payment = await paymentsRepo().findById(id);
	const results = await Promise.all([1, 2, 3].map(async () => processor().execute({ payment: await paymentsRepo().findById(id) })));
	assert.equal(results.filter((r) => !r.alreadyProcessed && !r.inFlight).length, 1);
	assert.equal(inDays((await read(sub)).expiresAt), 40);
	assert.equal((await stored(id)).processingLockToken, null);
	assert.ok(payment);
});

t("different payments and an extension on one account all count", async () => {
	const { account, sub, planId } = await renewable();
	const [a, b] = [await makePayment(account, planId), await makePayment(account, planId)];
	const admin = await makeUser();
	const [, , res] = await Promise.all([process_(a), process_(b), extend(admin, sub, 5)]);
	assert.equal(res.status, 200);
	assert.equal(inDays((await read(sub)).expiresAt), 75);
	assert.equal((await read(sub)).appliedPaymentIds.length, 2);
});

t("a retry after a crash does not add the time twice, even after a later payment", async () => {
	const { account, sub, planId } = await renewable();
	const [a, b] = [await makePayment(account, planId), await makePayment(account, planId)];
	const repo = paymentsRepo();
	const complete = repo.completeProcessing;
	repo.completeProcessing = async () => { throw new Error("crash"); };
	await assert.rejects(process_(a), (e) => e.subscriptionApplied === true);
	repo.completeProcessing = complete;
	await process_(b);
	await process_(a);
	assert.equal(inDays((await read(sub)).expiresAt), 70);
	assert.equal((await stored(a)).businessProcessed, true);
});

t("only the owner can renew, release or complete; takeover needs an expired lease", async () => {
	const { account, planId } = await renewable();
	const id = await makePayment(account, planId);
	const repo = paymentsRepo();
	const first = await repo.claimForProcessing(id);
	assert.equal(await repo.claimForProcessing(id), null);
	assert.equal((await process_(id)).inFlight, true);
	await repo.releaseProcessingLock(id, "not-the-owner");
	assert.equal((await stored(id)).processingLockToken, first.lockToken);

	await repo.expirePayments([new mongoose.Types.ObjectId(id)]);
	assert.equal((await stored(id)).status, "pending", "a locked payment is not expired");
	const failed = await repo.findById(id);
	failed.markFailed("stale");
	await assert.rejects(repo.update(id, failed), /being processed/);

	await Payment.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { processingLockedAt: new Date(Date.now() - 180000) } });
	const second = await repo.claimForProcessing(id);
	assert.ok(second);
	assert.equal(await repo.renewProcessingLock(id, first.lockToken), false);
	assert.equal(await repo.completeProcessing(id, first.lockToken, second), null);
	await repo.releaseProcessingLock(id, second.lockToken);
	await repo.expirePayments([new mongoose.Types.ObjectId(id)]);
	assert.equal((await stored(id)).status, "expired");
});

t("verify reports success only once the payment has been applied", async () => {
	const { account, sub, planId } = await renewable();
	const id = await makePayment(account, planId, "renewal", { status: "successful" });
	const payment = await paymentsRepo().findById(id);
	const verify = () => container.createScope().resolve("verifyPayment")
		.execute({ userId: payment.userId, reference: payment.gatewayReference });

	// Another worker takes the lock and stays busy until released.
	const repo = paymentsRepo();
	const complete = repo.completeProcessing;
	let release, reached;
	const gate = new Promise((r) => { release = r; });
	const atCompletion = new Promise((r) => { reached = r; });
	repo.completeProcessing = async function (...args) {
		reached();
		await gate;
		return complete.apply(this, args);
	};

	let worker;
	try {
		// Successful but unprocessed: verification applies it (held open here).
		worker = verify();
		await atCompletion;
		assert.equal((await stored(id)).businessProcessed, false);

		const during = await verify();
		assert.equal(during.status, "pending");
		assert.equal(during.subscription, undefined);
	} finally {
		release();
		repo.completeProcessing = complete;
	}
	assert.equal((await worker).status, "successful");

	const after = await verify();
	assert.equal(after.status, "successful");
	assert.equal(after.alreadyProcessed, true);
	assert.equal((await stored(id)).businessProcessed, true);
	assert.equal(inDays((await read(sub)).expiresAt), 40, "applied exactly once");
});

t("the hotspot status check applies a successful, unprocessed payment", async () => {
	const { account, sub, planId } = await renewable();
	const paidAt = new Date(Date.now() - 40 * DAY);
	const id = await makePayment(account, planId, "renewal", { status: "successful", processedAt: paidAt });
	const reference = (await stored(id)).gatewayReference;
	const check = () => container.createScope().resolve("getHotspotConnectionStatus").execute({ reference });

	const lock = await paymentsRepo().claimForProcessing(id);
	assert.equal((await check()).stage, "awaiting_payment");
	await paymentsRepo().releaseProcessingLock(id, lock.lockToken);
	await redis.del(`hotspot-verify:${id}`); // the check is throttled

	const result = await check();
	assert.equal(result.businessProcessed, true);
	assert.equal(inDays((await read(sub)).expiresAt), 40);
	assert.equal((await stored(id)).processedAt.getTime(), paidAt.getTime(), "reporting date unchanged");
});

// ---- idempotency keys ------------------------------------------------------
t("several manual cash payments without an idempotency key can be recorded", async () => {
	await Payment.init(); // the real unique sparse index
	const index = (await Payment.collection.indexes()).find((i) => i.key.idempotencyKey);
	assert.deepEqual([index.unique, index.sparse], [true, true]);

	const account = await makeAccount();
	const planId = await makePlan();
	const record = () => container.createScope().resolve("recordPayment")
		.execute({ actorId: String(ids()), accountId: account.id, planId, paymentChannel: "cash" });
	for (let i = 0; i < 3; i++) await record();

	const saved = await Payment.collection.find({ accountId: new mongoose.Types.ObjectId(account.id) }).toArray();
	assert.equal(saved.length, 3);
	assert.ok(saved.every((p) => !("idempotencyKey" in p) && p.status === "successful" && p.businessProcessed));
});

t("non-empty idempotency keys stay unique; empty ones are not stored", async () => {
	await Payment.init();
	const repo = paymentsRepo();
	const account = await makeAccount();
	const planId = await makePlan();
	const template = await repo.findById(await makePayment(account, planId));
	const create = (idempotencyKey) => {
		const copy = Object.assign(Object.create(Object.getPrototypeOf(template)), template);
		return repo.create(Object.assign(copy, { id: undefined, gatewayReference: `K-${ids()}`, idempotencyKey }));
	};

	await create("same-key");
	await assert.rejects(create("same-key"), (e) => e.code === 11000);
	for (const empty of [null, null, "", "", "   "]) await create(empty);
	// $exists matters: a null match alone would also count documents with no field.
	// $not /\S/ covers null, empty and any whitespace-only value.
	assert.equal(await Payment.collection.countDocuments({ idempotencyKey: { $exists: true, $not: /\S/ } }), 0);
	assert.equal(await Payment.collection.countDocuments({ idempotencyKey: { $exists: false } }), 5);
	assert.equal(await Payment.collection.countDocuments({ idempotencyKey: { $exists: true } }), 2);
});

// ---- webhook ---------------------------------------------------------------
t("the webhook accepts an empty processor result and still rejects an in-progress one", async () => {
	const { HandleWebhook } = await import("../src/modules/payment/usecases/system/handle-webhook.usecase.js");
	const { account, planId } = await renewable();
	const id = await makePayment(account, planId);
	const { gatewayReference } = await stored(id);
	const deliver = (outcome) => new HandleWebhook({
		paymentRepository: paymentsRepo(),
		paymentGatewayRegistry: { get: () => ({
			verifyWebhookSignature: () => true,
			parseWebhookEvent: () => ({ kind: "payment", reference: gatewayReference, status: "successful", amountKobo: 100000 })
		}) },
		processSuccessfulPayment: { execute: async () => outcome },
		auditService: null
	}).execute({ gateway: "paystack", rawBody: "{}", signature: "s", payload: {} });

	assert.deepEqual(await deliver(undefined), { handled: true });
	await assert.rejects(deliver({ inFlight: true }), (e) => e.code === "PAYMENT_IN_PROGRESS");
	assert.deepEqual(await deliver({ alreadyProcessed: true }), { handled: true, alreadyProcessed: true });
});
