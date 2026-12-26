// Phase 4: reliable disconnection. Same setup as the cancellation tests.
//   MONGO_TEST_URI=mongodb://127.0.0.1:27017/x REDIS_TEST_URL=redis://127.0.0.1:6379/15 npm test
import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const mongoUri = process.env.MONGO_TEST_URI;
// Each integration file flushes its Redis database and files run in parallel,
// so each one takes its own database, counted from the one in REDIS_TEST_URL.
const REDIS_DB_OFFSET = 2;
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
	await mongoose.connect(mongoUri, { dbName: `ws_phase4_${process.pid}_${Date.now()}` });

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
const suspendSub = (admin, id) => api(admin, "PATCH", `/${id}/suspend`, { reason: "test" });
const expiryJob = () => container.createScope().resolve("expireSubscriptions").execute();
async function setup(hosts = ["r1"], overrides = {}) {
	const account = await makeAccount();
	const rs = [];
	for (const host of hosts) {
		const router = await makeRouter(host);
		addUser(router, "hotspot", account.wsnId, 2);
		rs.push(router);
	}
	await link(account, ...rs);
	return { account, routers: rs, user: rs[0].box.hotspot[0], sub: await makeSub(account, overrides) };
}

t("suspension is pending until every router confirms, with per-router results", async () => {
	const { routers: [up, down], sub } = await setup(["up", "down"]);
	down.box.down = true;
	const admin = await makeUser();
	assert.equal((await suspendSub(admin, sub)).status, 200);
	assert.equal((await read(sub)).disconnection.status, "pending");

	await drain({ final: true });
	let stored = await read(sub);
	assert.equal(stored.disconnection.status, "failed");
	assert.equal(stored.mikrotikStatus, "failed", "one success does not hide the failure");
	assert.deepEqual(Object.fromEntries(stored.disconnection.routers.map((r) => [r.name, r.outcome])), { up: "disabled", down: "failed" });
	assert.equal(up.box.hotspot.length, 1);

	down.box.down = false;
	assert.equal((await api(admin, "POST", `/${sub}/retry-disconnect`)).status, 200);
	await drain();
	stored = await read(sub);
	assert.equal(stored.disconnection.status, "succeeded");
	assert.equal(stored.mikrotikStatus, "synced");
	assert.equal(down.box.active.length, 0);
});

t("expiry disconnects through the verified job", async () => {
	const { sub, routers: [router], user } = await setup(["r1"], { expiresAt: new Date(Date.now() - DAY) });
	await expiryJob();
	await drain();
	assert.equal((await read(sub)).disconnection.status, "succeeded");
	assert.equal(user.disabled, "true");
	assert.equal(router.box.active.length, 0);
});

t("a queueing failure is reported and stays retryable", async () => {
	const { sub } = await setup();
	const admin = await makeUser();
	const add = queue.add;
	queue.add = async () => { throw new Error("redis down"); };
	try {
		assert.equal((await suspendSub(admin, sub)).status, 409);
	} finally {
		queue.add = add;
	}
	assert.equal((await read(sub)).disconnection.status, "failed");
	assert.equal((await api(admin, "POST", `/${sub}/retry-disconnect`)).status, 200);
	await drain();
	assert.equal((await read(sub)).disconnection.status, "succeeded");
});

t("a delayed job never cuts a resumed or replaced subscription", async () => {
	const resumed = await setup(["a"]);
	const admin = await makeUser();
	await suspendSub(admin, resumed.sub);
	await Sub.updateOne({ _id: resumed.sub }, { status: "active" });
	await drain();
	assert.equal(resumed.user.disabled, "false");
	assert.equal((await read(resumed.sub)).disconnection.status, "not_required");

	const replaced = await setup(["b"], { expiresAt: new Date(Date.now() - DAY) });
	await expiryJob();
	await makeSub(replaced.account);
	await drain();
	assert.equal(replaced.user.disabled, "false");
});

t("a data-cap block applies, but not after a renewal", async () => {
	const block = async (id) => container.createScope().resolve("networkService")
		.suspend(await container.resolve("subscriptionRepository").findById(id));
	const capped = await setup(["a"]);
	await block(capped.sub);
	await drain();
	assert.equal(capped.user.disabled, "true");

	const renewed = await setup(["b"]);
	await block(renewed.sub);
	await Sub.updateOne({ _id: renewed.sub }, { expiresAt: new Date(Date.now() + 60 * DAY) });
	await drain();
	assert.equal(renewed.user.disabled, "false");
});

t("an older job cannot overwrite a newer result", async () => {
	const { sub } = await setup();
	const admin = await makeUser();
	await suspendSub(admin, sub);
	const [old] = await waiting();
	await api(admin, "POST", `/${sub}/retry-disconnect`);
	await drain();
	assert.equal((await runJob({ data: old.data, attemptsMade: 0, opts: {} }, container)).skipped, "superseded_request");
	const repo = container.resolve("subscriptionRepository");
	assert.equal(await repo.recordDisconnection(sub, old.data.requestId, { status: "failed", reason: "late" }), null);
	assert.equal((await read(sub)).disconnection.status, "succeeded");
});

t("no verified router association means manual review", async () => {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	const sub = await makeSub(account);
	await suspendSub(await makeUser(), sub);
	await drain();
	assert.equal((await read(sub)).disconnection.status, "manual_review");
	assert.equal(fakeClient.log.length, 0);
});

t("canceling after a failed expiry disconnection finishes the job", async () => {
	const { sub, routers: [router], user } = await setup(["r1"], { expiresAt: new Date(Date.now() - DAY) });
	router.box.down = true;
	await expiryJob();
	await drain({ final: true });
	router.box.down = false;
	await cancel(await makeUser(), sub, { confirmMistake: true });
	await drain();
	assert.equal((await read(sub)).disconnection.status, "succeeded");
	assert.equal(user.disabled, "true");
});

// ---- account actions without a subscription --------------------------------
const act = (name, accountId) => container.createScope().resolve(name).execute({ actorId: String(ids()), accountId });
const accessOf = async (id) => (await mongoose.connection.collection("accounts").findOne({ _id: new mongoose.Types.ObjectId(id) })).routerAccess;
async function bare(linked = true) {
	const router = await makeRouter("r1");
	const account = await makeAccount();
	addUser(router, "hotspot", account.wsnId);
	if (linked) await link(account, router);
	return { router, account, user: router.box.hotspot[0] };
}

for (const [name, status] of [["suspendAccount", "suspend"], ["pauseAccount", "pause"], ["terminateAccount", "terminate"]]) {
	t(`${status} without a subscription still disables the linked user, and retries`, async () => {
		const { router, account, user } = await bare();
		router.box.down = true;
		await assert.rejects(act(name, account.id), /not confirmed/);
		assert.equal((await accessOf(account.id)).status, "failed");
		router.box.down = false;
		await act(name, account.id);
		assert.equal((await accessOf(account.id)).status, "disabled");
		assert.equal((await accessOf(account.id)).operation, status);
		assert.equal(user.disabled, "true");
		assert.equal(router.box.active.length, 0);
	});
}

t("no link or a missing router record is manual review, not success", async () => {
	const unlinked = await bare(false);
	await assert.rejects(act("suspendAccount", unlinked.account.id), /cannot be established/);
	assert.equal((await accessOf(unlinked.account.id)).status, "manual_review");
	assert.equal(fakeClient.log.length, 0);

	const missing = await makeAccount();
	await link(missing, { id: String(ids()) });
	await assert.rejects(act("pauseAccount", missing.id), /no longer exists/);
	assert.equal((await accessOf(missing.id)).status, "manual_review");
});

t("resuming clears the earlier disconnection result", async () => {
	const { account } = await bare();
	await act("suspendAccount", account.id);
	await act("resumeAccount", account.id);
	assert.equal(await accessOf(account.id), null);
});

t("termination is refused while a subscription is live, unless confirmed", async () => {
	const { account, user } = await setup();
	await assert.rejects(act("terminateAccount", account.id), /active subscription/);
	assert.equal(user.disabled, "false");
	await container.createScope().resolve("terminateAccount")
		.execute({ actorId: String(ids()), accountId: account.id, confirmEndActiveSubscription: true });
	assert.equal(user.disabled, "true");
});

t("a retry keeps its identity and a failed router whose link has gone", async () => {
	const { account, routers: [up, down] } = await setup(["up", "down"]);
	down.box.down = true;
	await assert.rejects(act("suspendAccount", account.id), /not confirmed/);
	const first = await accessOf(account.id);
	await mongoose.connection.collection("routerprovisionings").deleteMany({ routerId: new mongoose.Types.ObjectId(down.id) });
	await assert.rejects(act("suspendAccount", account.id), /not confirmed/);
	const second = await accessOf(account.id);
	assert.equal(second.requestId, first.requestId);
	assert.equal(second.attempt, 2);
	assert.equal(second.routers.length, 2);
	const writes = () => fakeClient.log.filter((c) => c.host === "up" && c.command.endsWith("/set")).length;
	assert.equal(writes(), 1, "the confirmed router is only read on retry");
});

t("customer responses never include router disconnection records", async () => {
	const { account, sub } = await setup();
	await suspendSub(await makeUser(), sub);
	await drain();
	await act("suspendAccount", account.id);
	const owner = await mongoose.connection.collection("accounts").findOne({ _id: new mongoose.Types.ObjectId(account.id) });
	const user = { token: container.resolve("tokenService").generateAccessToken({ sub: String(owner.userId), id: String(owner.userId), role: "customer" }) };
	const root = base.replace("/subscriptions/admin", "");
	const get = async (url) => {
		const res = await fetch(url, { headers: { authorization: `Bearer ${user.token}` } });
		assert.equal(res.status, 200, url);
		return (await res.json()).data;
	};
	await mongoose.connection.collection("subscriptions").updateOne({ _id: new mongoose.Types.ObjectId(sub) }, { $set: { userId: owner.userId } });

	const subscriptions = await get(`${root}/subscriptions/me`);
	assert.equal(subscriptions.length, 1);
	assert.ok(!("disconnection" in subscriptions[0]));
	const accounts = await get(`${root}/accounts/me`);
	assert.equal(accounts.length, 1);
	assert.ok(!("routerAccess" in accounts[0]));
});

t("only someone who may cancel can end a live subscription by terminating", async () => {
	const { account, user } = await setup();
	const root = base.replace("/subscriptions/admin", "/accounts/admin");
	const terminate = async (actor, body) => (await fetch(`${root}/${account.id}/terminate`, {
		method: "PATCH", headers: { "content-type": "application/json", authorization: `Bearer ${actor.token}` }, body: JSON.stringify(body)
	})).status;
	const staff = await makeUser("staff");

	assert.equal(await terminate(staff, { confirmEndActiveSubscription: true }), 403);
	assert.equal(await terminate(staff, {}), 409);
	assert.equal(user.disabled, "false");
	assert.equal(await terminate(await makeUser(), { confirmEndActiveSubscription: true }), 200);
	assert.equal(user.disabled, "true");
});
