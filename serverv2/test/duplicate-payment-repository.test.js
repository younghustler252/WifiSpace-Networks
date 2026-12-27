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
		duplicateReconciliationStatus: "not_required", duplicateBusinessSnapshot: null,
		status: "duplicate", duplicateOfPaymentId: ids.original, duplicateReason: "twice",
		duplicatePreviousStatus: "pending", duplicateMarkedBy: ids.superadmin, duplicateMarkedAt: markedAt
	});
	assert.equal(Object.keys(update).join(), "$set");
});

test("an entity carrying status duplicate cannot overwrite an already-duplicate record", async () => {
	const stored = { _id: ids.candidate, status: "duplicate", duplicateOfPaymentId: ids.original };
	const model = recordingModel({
		findOneAndUpdate: async (filter, update) => {
			model.calls.push(["findOneAndUpdate", filter, update]);
			return filter.status?.$ne === stored.status ? null : stored;
		},
		exists: async (filter) => (filter.status === stored.status ? { _id: stored._id } : null)
	});
	const incoming = makePayment({ status: PAYMENT_STATUSES.DUPLICATE, duplicateOfPaymentId: ids.other, duplicateReason: "overwrite attempt" });

	await assert.rejects(repoWith(model).update(ids.candidate, incoming), (error) => error.statusCode === 409 && error.code === "PAYMENT_MARKED_DUPLICATE");
	const [, filter] = model.calls.find(([name]) => name === "findOneAndUpdate");
	assert.deepEqual(filter, { _id: ids.candidate, status: { $ne: "duplicate" } });
	assert.equal(stored.duplicateOfPaymentId, ids.original);
});

test("generic update filter always excludes duplicates, whatever the incoming status", async () => {
	for (const status of Object.values(PAYMENT_STATUSES)) {
		const model = recordingModel({ findOneAndUpdate: async (filter) => { model.calls.push(["findOneAndUpdate", filter]); return { _id: ids.candidate }; } });
		await repoWith(model).update(ids.candidate, makePayment({ status })).catch(() => {});
		const [, filter] = model.calls.find(([name]) => name === "findOneAndUpdate");
		assert.deepEqual(filter.status, { $ne: "duplicate" }, status);
	}
});

test("duplicate records cannot be deleted or have their processing lock touched", async () => {
	const model = recordingModel({
		findOneAndDelete: async (filter) => { model.calls.push(["findOneAndDelete", filter]); return null; },
		updateOne: async (filter) => { model.calls.push(["updateOne", filter]); return {}; }
	});
	const repo = repoWith(model);
	await repo.delete(ids.candidate);
	await repo.releaseProcessingLock(ids.candidate, "token");

	assert.deepEqual(model.calls.find(([n]) => n === "findOneAndDelete")[1], { _id: ids.candidate, status: { $ne: "duplicate" } });
	assert.deepEqual(model.calls.find(([n]) => n === "updateOne")[1], { _id: ids.candidate, status: { $ne: "duplicate" }, processingLockToken: "token" });
});

test("marking a processed successful payment matches the processed flag it was checked with", async () => {
	const model = recordingModel();
	await repoWith(model).markAsDuplicate({
		id: ids.candidate, originalId: ids.original, expectedStatus: "successful", expectedBusinessProcessed: true,
		reconciliationStatus: "required", businessSnapshot: { linkConfidence: "confirmed" }, reason: "twice", actorId: ids.superadmin, markedAt: new Date()
	});
	const [, filter, update] = model.calls.find(([name]) => name === "findOneAndUpdate");
	assert.equal(filter.status, "successful");
	assert.equal(filter.businessProcessed, true);
	assert.equal(update.$set.duplicateReconciliationStatus, "required");
	assert.deepEqual(update.$set.duplicateBusinessSnapshot, { linkConfidence: "confirmed" });
});

test("the admin list can filter by reconciliation status and ignores unknown or object values", () => {
	const repo = repoWith(recordingModel());
	assert.deepEqual(repo.buildQuery({ duplicateReconciliationStatus: "required" }), { duplicateReconciliationStatus: "required" });
	assert.deepEqual(repo.buildQuery({ duplicateReconciliationStatus: "bogus" }), {});
	assert.deepEqual(repo.buildQuery({ duplicateReconciliationStatus: { $ne: "x" } }), {});
});

test("reverting clears the reconciliation fields", async () => {
	const model = recordingModel();
	await repoWith(model).revertDuplicateClassification({ id: ids.candidate, actorId: ids.superadmin, previousStatus: "successful" });
	const [, , update] = model.calls.find(([name]) => name === "findOneAndUpdate");
	assert.equal(update.$set.duplicateReconciliationStatus, null);
	assert.equal(update.$set.duplicateBusinessSnapshot, null);
});
