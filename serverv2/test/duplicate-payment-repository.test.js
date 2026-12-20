import test from "node:test";
import assert from "node:assert/strict";
import { PaymentRepositoryMongo } from "../src/modules/payment/repositories/payment.repository.mongo.js";
import { PAYMENT_STATUSES } from "../src/modules/payment/domain/payment.enum.js";
import { makePayment, ids } from "./helpers/duplicate-payment.fixtures.js";

const recordingModel = (overrides = {}) => {
	const calls = [];
	const chain = (result) => {
		const query = { sort: () => query, populate: () => query, lean: async () => result, then: (resolve) => resolve(result) };
		return query;
	};
	const model = {
		calls,
		find: (filter) => { calls.push(["find", filter]); return chain([]); },
		aggregate: async (pipeline) => { calls.push(["aggregate", pipeline]); return []; },
		countDocuments: async (filter) => { calls.push(["countDocuments", filter]); return 0; },
		findOneAndUpdate: async (filter, update, options) => { calls.push(["findOneAndUpdate", filter, update, options]); return null; },
		updateMany: async (filter, update) => { calls.push(["updateMany", filter, update]); return {}; },
		exists: async (filter) => { calls.push(["exists", filter]); return null; },
		findById: () => chain(null),
		...overrides
	};
	return model;
};

const repoWith = (model) => { const repo = new PaymentRepositoryMongo(); repo.model = model; return repo; };

test("successful revenue totals only match successful payments, never duplicates", async () => {
	const model = recordingModel();
	await repoWith(model).getRevenueStats();
	const [, pipeline] = model.calls.find(([name]) => name === "aggregate");
	assert.deepEqual(pipeline[0], { $match: { status: "successful" } });
	assert.notEqual(PAYMENT_STATUSES.DUPLICATE, pipeline[0].$match.status);
});

test("successful count only matches successful payments", async () => {
	const model = recordingModel();
	await repoWith(model).countSuccessfulPayments();
	const [, filter] = model.calls.find(([name]) => name === "countDocuments");
	assert.deepEqual(filter, { status: "successful" });
});

test("customer payment history excludes duplicates unless explicitly included", async () => {
	const model = recordingModel();
	const repo = repoWith(model);
	await repo.findByUser(ids.user);
	await repo.findByAccount(ids.account);
	await repo.findByUser(ids.user, { includeDuplicates: true });

	const finds = model.calls.filter(([name]) => name === "find").map(([, filter]) => filter);
	assert.deepEqual(finds[0], { userId: ids.user, status: { $ne: "duplicate" } });
	assert.deepEqual(finds[1], { accountId: ids.account, status: { $ne: "duplicate" } });
	assert.deepEqual(finds[2], { userId: ids.user });
});

test("admin list can filter by the duplicate status on the server", () => {
	assert.deepEqual(repoWith(recordingModel()).buildQuery({ status: "duplicate" }), { status: "duplicate" });
});

test("processing claims exclude duplicate records", async () => {
	const model = recordingModel();
	await repoWith(model).claimForProcessing(ids.candidate);
	const [, filter] = model.calls.find(([name]) => name === "findOneAndUpdate");
	assert.deepEqual(filter.status, { $ne: "duplicate" });
	assert.equal(filter.businessProcessed, false);
});

test("generic updates cannot overwrite a duplicate record", async () => {
	const model = recordingModel({ exists: async () => ({ _id: ids.candidate }) });
	const repo = repoWith(model);

	await assert.rejects(repo.update(ids.candidate, makePayment({ status: PAYMENT_STATUSES.SUCCESSFUL })), (error) => error.statusCode === 409 && error.code === "PAYMENT_MARKED_DUPLICATE");
	const [, filter] = model.calls.find(([name]) => name === "findOneAndUpdate");
	assert.deepEqual(filter, { _id: ids.candidate, status: { $ne: "duplicate" } });
});

test("expiry only touches initiated or pending payments", async () => {
	const model = recordingModel();
	await repoWith(model).expirePayments([ids.candidate]);
	const [, filter] = model.calls.find(([name]) => name === "updateMany");
	assert.deepEqual(filter.status, { $in: ["initiated", "pending"] });
});

test("marking as duplicate is one conditional atomic update", async () => {
	const model = recordingModel();
	const markedAt = new Date();
	await repoWith(model).markAsDuplicate({ id: ids.candidate, originalId: ids.original, expectedStatus: "pending", reason: "twice", actorId: ids.superadmin, markedAt });

	const updates = model.calls.filter(([name]) => name === "findOneAndUpdate");
	assert.equal(updates.length, 1);
	const [, filter, update] = updates[0];

	assert.equal(filter._id, ids.candidate);
	assert.equal(filter.status, "pending");
	assert.equal(filter.businessProcessed, false);
	assert.deepEqual(filter.$or, [{ duplicateOfPaymentId: null }, { duplicateOfPaymentId: { $exists: false } }]);
	assert.deepEqual(update.$set, {
		status: "duplicate", duplicateOfPaymentId: ids.original, duplicateReason: "twice",
		duplicatePreviousStatus: "pending", duplicateMarkedBy: ids.superadmin, duplicateMarkedAt: markedAt
	});
	assert.equal(Object.keys(update).join(), "$set");
});
