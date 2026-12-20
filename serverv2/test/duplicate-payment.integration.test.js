import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { PaymentRepositoryMongo } from "../src/modules/payment/repositories/payment.repository.mongo.js";
import PaymentModel from "../src/modules/payment/database/payment.model.js";
import { MarkPaymentDuplicate } from "../src/modules/payment/usecases/admin/mark-payment-duplicate.usecase.js";
import { HandleWebhook } from "../src/modules/payment/usecases/system/handle-webhook.usecase.js";
import { PAYMENT_STATUSES } from "../src/modules/payment/domain/payment.enum.js";
import { FakeAuditService, makePayment, makeAssessment, ids, superadmin } from "./helpers/duplicate-payment.fixtures.js";

const uri = process.env.MONGO_TEST_URI;
const skip = uri ? false : "MONGO_TEST_URI is not set, real MongoDB integration tests skipped";
const dbName = `wifispace_dup_test_${process.pid}_${Date.now()}`;

let repo;
let counter = 0;

const seed = async (overrides = {}) => {
	counter += 1;
	return repo.create(makePayment({ id: undefined, gatewayReference: `REF-${process.pid}-${counter}`, ...overrides }));
};

const run = (usecase, candidate, original, overrides = {}) =>
	usecase.execute({
		actor: superadmin,
		paymentId: candidate.id,
		originalReference: original.gatewayReference,
		reason: "Entered twice by mistake",
		confirmAccidentalDuplicate: true,
		acknowledgeBusinessEffects: true,
		...overrides
	});

before(async () => {
	if (skip) return;
	await mongoose.connect(uri, { dbName, autoIndex: true });
	await PaymentModel.init();
	repo = new PaymentRepositoryMongo();
});

beforeEach(async () => {
	if (skip) return;
	await PaymentModel.deleteMany({});
});

after(async () => {
	if (skip) return;
	await mongoose.connection.dropDatabase();
	await mongoose.disconnect();
});

test("the duplicateOfPaymentId partial index exists in the database", { skip }, async () => {
	const indexes = await PaymentModel.collection.indexes();
	const index = indexes.find((i) => i.key.duplicateOfPaymentId === 1);

	assert.ok(index, `indexes found: ${indexes.map((i) => i.name).join(", ")}`);
	assert.deepEqual(index.partialFilterExpression, { duplicateOfPaymentId: { $type: "objectId" } });
});

test("classification persists every field and leaves the original untouched", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const candidate = await seed();
	const audit = new FakeAuditService();
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: audit, duplicateAssessmentService: makeAssessment() });
	const before = await PaymentModel.findById(original.id).lean();

	const { payment } = await run(usecase, candidate, original);

	assert.equal(payment.status, "duplicate");
	const stored = await PaymentModel.findById(candidate.id).lean();
	assert.equal(stored.status, "duplicate");
	assert.equal(String(stored.duplicateOfPaymentId), original.id);
	assert.equal(stored.duplicateReason, "Entered twice by mistake");
	assert.equal(stored.duplicatePreviousStatus, "pending");
	assert.equal(String(stored.duplicateMarkedBy), ids.superadmin);
	assert.ok(stored.duplicateMarkedAt instanceof Date);
	assert.equal(stored.gatewayReference, candidate.gatewayReference);
	assert.equal(stored.amount.total, 15000);
	assert.equal(audit.entries.length, 1);

	assert.deepEqual(await PaymentModel.findById(original.id).lean(), before);
});

test("concurrent classification requests produce exactly one classification and one audit entry", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const candidate = await seed();
	const audit = new FakeAuditService();
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: audit, duplicateAssessmentService: makeAssessment() });

	const results = await Promise.allSettled(Array.from({ length: 12 }, () => run(usecase, candidate, original)));

	assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
	for (const failed of results.filter((r) => r.status === "rejected")) assert.equal(failed.reason.statusCode, 409);
	assert.equal(audit.entries.length, 1);
	assert.equal(await PaymentModel.countDocuments({ duplicateOfPaymentId: original.id }), 1);
});

test("a failed audit write rolls the classification back in the database", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const candidate = await seed();
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: new FakeAuditService({ fail: true, duplicateAssessmentService: makeAssessment() }) });

	await assert.rejects(run(usecase, candidate, original), (error) => error.code === "DUPLICATE_AUDIT_FAILED");

	const stored = await PaymentModel.findById(candidate.id).lean();
	assert.equal(stored.status, "pending");
	assert.equal(stored.duplicateOfPaymentId, null);
	assert.equal(stored.duplicateReason, null);
	assert.equal(stored.duplicateMarkedBy, null);
});

test("business-processed non-successful and refunded records are never changed", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: new FakeAuditService(), duplicateAssessmentService: makeAssessment() });

	const processed = await seed({ status: PAYMENT_STATUSES.PENDING, businessProcessed: true });
	const refunded = await seed({ status: PAYMENT_STATUSES.REFUNDED });

	for (const record of [processed, refunded]) {
		await assert.rejects(run(usecase, record, original), (error) => error.statusCode === 409);
		assert.notEqual((await PaymentModel.findById(record.id).lean()).status, "duplicate");
	}
});

test("a stale generic update cannot overwrite a duplicate record", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const candidate = await seed();
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: new FakeAuditService(), duplicateAssessmentService: makeAssessment() });
	const stale = await repo.findById(candidate.id);
	await run(usecase, candidate, original);

	stale.status = PAYMENT_STATUSES.SUCCESSFUL;
	await assert.rejects(repo.update(candidate.id, stale), (error) => error.code === "PAYMENT_MARKED_DUPLICATE");

	const duplicateShaped = await repo.findById(candidate.id);
	duplicateShaped.duplicateReason = "overwritten";
	await assert.rejects(repo.update(candidate.id, duplicateShaped), (error) => error.code === "PAYMENT_MARKED_DUPLICATE");

	const stored = await PaymentModel.findById(candidate.id).lean();
	assert.equal(stored.status, "duplicate");
	assert.equal(stored.duplicateReason, "Entered twice by mistake");
});

test("duplicates cannot be claimed for processing, expired, deleted or lock-released", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const candidate = await seed();
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: new FakeAuditService(), duplicateAssessmentService: makeAssessment() });
	await run(usecase, candidate, original);

	assert.equal(await repo.claimForProcessing(candidate.id), null);
	await repo.expirePayments([candidate.id]);
	assert.equal(await repo.delete(candidate.id), null);
	await repo.releaseProcessingLock(candidate.id);

	const stored = await PaymentModel.findById(candidate.id).lean();
	assert.equal(stored.status, "duplicate");
});

test("revenue, successful count and customer history ignore duplicates; admin list can find them", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true, processedAt: new Date() });
	const candidate = await seed();
	await seed({ status: PAYMENT_STATUSES.FAILED });
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: new FakeAuditService(), duplicateAssessmentService: makeAssessment() });

	const revenueBefore = await repo.getRevenueStats();
	const countBefore = await repo.countSuccessfulPayments();
	await run(usecase, candidate, original);

	assert.equal((await repo.getRevenueStats()).totalRevenue, revenueBefore.totalRevenue);
	assert.equal(revenueBefore.totalRevenue, 15000);
	assert.equal(await repo.countSuccessfulPayments(), countBefore);
	assert.equal(countBefore, 1);

	const mine = await repo.findByUser(ids.user);
	assert.ok(!mine.some((p) => p.id === candidate.id));
	assert.equal(mine.length, 2);
	assert.ok((await repo.findByUser(ids.user, { includeDuplicates: true })).some((p) => p.id === candidate.id));

	const filtered = await PaymentModel.find(repo.buildQuery({ status: "duplicate" })).lean();
	assert.deepEqual(filtered.map((p) => String(p._id)), [candidate.id]);
});

test("a webhook for a duplicate is ignored and leaves the record unchanged, a normal payment is processed once", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const candidate = await seed();
	const normal = await seed({ status: PAYMENT_STATUSES.PENDING });
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: new FakeAuditService(), duplicateAssessmentService: makeAssessment() });
	await run(usecase, candidate, original);

	const processed = [];
	const gateway = (reference) => ({
		verifyWebhookSignature: () => true,
		parseWebhookEvent: () => ({ kind: "payment", reference, status: "successful", amountKobo: 1500000 })
	});
	const handler = (reference) =>
		new HandleWebhook({
			paymentRepository: repo,
			paymentGatewayRegistry: { get: () => gateway(reference) },
			processSuccessfulPayment: { execute: async ({ payment }) => { processed.push(payment.id); } },
			auditService: null
		});
	const deliver = (reference) => handler(reference).execute({ gateway: "paystack", rawBody: "{}", signature: "s", payload: {} });

	const ignored = await deliver(candidate.gatewayReference);
	assert.equal(ignored.reason, "payment_marked_duplicate");
	assert.deepEqual(processed, []);
	assert.equal((await PaymentModel.findById(candidate.id).lean()).status, "duplicate");

	await deliver(normal.gatewayReference);
	assert.deepEqual(processed, [normal.id]);
});

test("known issue: parallel processing claims should be exclusive", { skip, todo: "processingLockedAt is not in the payment schema, so the lock may not persist" }, async () => {
	const payment = await seed({ status: PAYMENT_STATUSES.PENDING });
	const claims = await Promise.all([repo.claimForProcessing(payment.id), repo.claimForProcessing(payment.id)]);
	assert.equal(claims.filter(Boolean).length, 1);
});

test("a successful, processed record is classified with the reconciliation fields persisted and the original unchanged", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const candidate = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: new FakeAuditService(), duplicateAssessmentService: makeAssessment() });
	const before = await PaymentModel.findById(original.id).lean();

	await run(usecase, candidate, original);

	const stored = await PaymentModel.findById(candidate.id).lean();
	assert.equal(stored.status, "duplicate");
	assert.equal(stored.duplicatePreviousStatus, "successful");
	assert.equal(stored.businessProcessed, true);
	assert.equal(stored.duplicateReconciliationStatus, "required");
	assert.equal(stored.duplicateBusinessSnapshot.businessProcessed, true);
	assert.deepEqual(await PaymentModel.findById(original.id).lean(), before);
	assert.equal(await PaymentModel.countDocuments({ duplicateReconciliationStatus: "required" }), 1);
});

test("without the acknowledgement a processed successful record is unchanged in the database", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const candidate = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: new FakeAuditService(), duplicateAssessmentService: makeAssessment() });

	await assert.rejects(run(usecase, candidate, original, { acknowledgeBusinessEffects: false }), (error) => error.code === "DUPLICATE_ACKNOWLEDGEMENT_REQUIRED");
	assert.equal((await PaymentModel.findById(candidate.id).lean()).status, "successful");
});

test("a duplicated successful record is excluded from revenue and the successful count", { skip }, async () => {
	const original = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const candidate = await seed({ status: PAYMENT_STATUSES.SUCCESSFUL, businessProcessed: true });
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: new FakeAuditService(), duplicateAssessmentService: makeAssessment() });
	assert.equal(await repo.countSuccessfulPayments(), 2);

	await run(usecase, candidate, original);

	assert.equal(await repo.countSuccessfulPayments(), 1);
});
