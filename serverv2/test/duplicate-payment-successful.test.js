import test from "node:test";
import assert from "node:assert/strict";
import { MarkPaymentDuplicate } from "../src/modules/payment/usecases/admin/mark-payment-duplicate.usecase.js";
import { PreviewPaymentDuplicate } from "../src/modules/payment/usecases/admin/preview-payment-duplicate.usecase.js";
import { markPaymentDuplicateSchema } from "../src/modules/payment/validators/payment.validators.js";
import { FakePaymentRepository, FakeAuditService, makePayment, makeOriginal, makeAssessment, makeSubscription, ids, ids2, superadmin } from "./helpers/duplicate-payment.fixtures.js";

const body = { originalReference: "REF-ORIG", reason: "Recorded twice by staff", confirmAccidentalDuplicate: true, acknowledgeBusinessEffects: true };
const day = 86400000;

const setup = ({ candidate = {}, original = {}, subscriptions = [makeSubscription()], auditFail = false } = {}) => {
	const repo = new FakePaymentRepository([
		makePayment({ status: "successful", businessProcessed: true, subscriptionId: ids2.subscription, paymentChannel: "cash", gateway: "cash", createdAt: new Date(), ...candidate }),
		makeOriginal({ paymentChannel: "cash", gateway: "cash", createdAt: new Date(Date.now() - 1000), ...original })
	]);
	const audit = new FakeAuditService({ fail: auditFail });
	const assessment = makeAssessment(subscriptions);
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: audit, duplicateAssessmentService: assessment });
	const preview = new PreviewPaymentDuplicate({ paymentRepository: repo, duplicateAssessmentService: assessment });
	const run = (overrides = {}, actor = superadmin) => usecase.execute({ actor, paymentId: ids.candidate, ...body, ...overrides });
	return { repo, audit, run, preview, usecase, snapshotOf: (id) => JSON.stringify(repo.store.get(id)) };
};

const rejects = (promise, { status, code }) => assert.rejects(promise, (error) => {
	if (status) assert.equal(error.statusCode, status);
	if (code) assert.equal(error.code, code);
	return true;
});

test("a successful, business-processed manual payment can be classified with acknowledgement", async () => {
	const { run, repo, audit, snapshotOf } = setup();
	const originalBefore = snapshotOf(ids.original);
	const { payment } = await run();

	assert.equal(payment.status, "duplicate");
	assert.equal(payment.duplicatePreviousStatus, "successful");
	assert.equal(payment.duplicateOfPaymentId, ids.original);
	assert.equal(payment.duplicateReconciliationStatus, "required");
	assert.equal(payment.duplicateBusinessSnapshot.linkConfidence, "confirmed");
	assert.equal(payment.duplicateBusinessSnapshot.manualReviewRequired, false);
	assert.equal(payment.duplicateBusinessSnapshot.subscriptionId, ids2.subscription);
	assert.equal(payment.businessProcessed, true);
	assert.equal(snapshotOf(ids.original), originalBefore);
	assert.equal(audit.entries.length, 1);
	assert.equal(audit.entries[0].metadata.reconciliationRequired, true);
	assert.equal(audit.entries[0].metadata.acknowledgedBusinessEffects, true);
	assert.equal(audit.entries[0].metadata.businessSnapshot.linkConfidence, "confirmed");
	assert.ok(audit.entries[0].metadata.dateComparison);
	assert.equal(audit.entries[0].newValue.duplicateReconciliationStatus, "required");
	assert.equal(repo.store.get(ids.candidate).status, "duplicate");
});

test("a processed candidate cannot be classified without the explicit acknowledgement", async () => {
	for (const value of [undefined, false, "true", 1, null]) {
		const { run, repo, audit } = setup();
		await rejects(run({ acknowledgeBusinessEffects: value }), { status: 400, code: "DUPLICATE_ACKNOWLEDGEMENT_REQUIRED" });
		assert.equal(repo.store.get(ids.candidate).status, "successful");
		assert.equal(audit.entries.length, 0);
	}
});

test("the request validator accepts the acknowledgement flag and still rejects unknown fields", () => {
	assert.equal(markPaymentDuplicateSchema.safeParse(body).success, true);
	assert.equal(markPaymentDuplicateSchema.safeParse({ ...body, acknowledgeBusinessEffects: "yes" }).success, false);
	assert.equal(markPaymentDuplicateSchema.safeParse({ ...body, extra: 1 }).success, false);
	assert.equal(markPaymentDuplicateSchema.safeParse({ ...body, confirmAccidentalDuplicate: false }).success, false);
});

test("wallet-channel payments are classified, flagged, and never trigger wallet or subscription writes", async () => {
	const { run, preview } = setup({ candidate: { paymentChannel: "wallet", gateway: "wallet" }, original: { paymentChannel: "wallet", gateway: "wallet" } });
	const info = await preview.execute({ actor: superadmin, paymentId: ids.candidate, originalReference: "REF-ORIG" });
	assert.ok(info.warnings.some((w) => w.code === "WALLET_DEBITED"));
	const { payment } = await run();
	assert.equal(payment.duplicateBusinessSnapshot.walletPaid, true);
	assert.equal(payment.duplicateReconciliationStatus, "required");
});

test("link is flagged superseded when a later payment changed the subscription", async () => {
	const { run } = setup({ subscriptions: [makeSubscription({ lastPaymentId: ids.other })] });
	const { payment } = await run();
	assert.equal(payment.duplicateBusinessSnapshot.linkConfidence, "superseded");
	assert.equal(payment.duplicateBusinessSnapshot.manualReviewRequired, true);
	assert.equal(payment.duplicateReconciliationStatus, "required");
});

test("link is flagged unverified when it cannot be established, never guessed", async () => {
	const cases = [
		setup({ candidate: { subscriptionId: null } }),
		setup({ subscriptions: [] }),
		setup({ subscriptions: [makeSubscription({ accountId: ids.otherAccount })] })
	];
	for (const { run } of cases) {
		const { payment } = await run();
		assert.equal(payment.duplicateBusinessSnapshot.linkConfidence, "unverified");
		assert.equal(payment.duplicateBusinessSnapshot.manualReviewRequired, true);
		assert.equal(payment.duplicateReconciliationStatus, "required");
	}
});

test("a successful payment that was never business-processed needs no acknowledgement or reconciliation", async () => {
	const { run } = setup({ candidate: { businessProcessed: false, subscriptionId: null } });
	const { payment } = await run({ acknowledgeBusinessEffects: undefined });
	assert.equal(payment.status, "duplicate");
	assert.equal(payment.duplicateReconciliationStatus, "not_required");
	assert.equal(payment.duplicateBusinessSnapshot.linkConfidence, "not_applicable");
});

test("matching validations still apply to successful candidates", async () => {
	for (const override of [{ amount: { total: 20000, base: 20000, discount: 0 } }, { planId: "64a0000000000000000000ff" }, { accountId: ids.otherAccount }, { cycles: 2 }, { userId: ids.otherUser }]) {
		const { run, repo } = setup({ candidate: override });
		await rejects(run(), { status: 400, code: "DUPLICATE_RELATIONSHIP_MISMATCH" });
		assert.equal(repo.store.get(ids.candidate).status, "successful");
	}
});

test("the original must still be a valid successful payment", async () => {
	for (const original of [{ status: "pending" }, { status: "failed" }, { status: "refunded" }]) {
		const { run, repo } = setup({ original });
		await rejects(run(), { status: 409, code: "DUPLICATE_INVALID_ORIGINAL" });
		assert.equal(repo.store.get(ids.candidate).status, "successful");
	}
});

test("a payment cannot be its own original and a duplicate cannot be reclassified", async () => {
	const { run } = setup();
	await rejects(run({ originalReference: "REF-DUP" }), { status: 400, code: "DUPLICATE_SELF_REFERENCE" });
	await run();
	await rejects(run(), { status: 409, code: "DUPLICATE_ALREADY_CLASSIFIED" });
});

test("a payment already referenced as someone's original cannot become a duplicate", async () => {
	const { run, repo } = setup();
	repo.store.set(ids.other, makePayment({ id: ids.other, gatewayReference: "REF-OTHER", status: "duplicate", duplicateOfPaymentId: ids.candidate }));
	await rejects(run(), { status: 409, code: "DUPLICATE_CONFLICT" });
});

test("a differing date gap or an earlier candidate is a warning and never blocks", async () => {
	const old = new Date(Date.now() - 10 * day);
	const { run, preview } = setup({ original: { paymentDate: old, createdAt: old } });
	const info = await preview.execute({ actor: superadmin, paymentId: ids.candidate, originalReference: "REF-ORIG" });
	assert.ok(info.warnings.some((w) => w.code === "DATE_GAP"));
	assert.ok(info.dates.paymentDateGapHours > 24);
	assert.ok(info.dates.candidatePaymentDate && info.dates.originalPaymentDate);
	assert.equal(info.dates.candidateRecordedBeforeOriginal, false);
	await run();

	const earlier = setup({ original: { createdAt: new Date(Date.now() + 1000) } });
	const second = await earlier.preview.execute({ actor: superadmin, paymentId: ids.candidate, originalReference: "REF-ORIG" });
	assert.ok(second.warnings.some((w) => w.code === "RECORDED_BEFORE_ORIGINAL"));
	await earlier.run();
});

test("audit failure reverts a successful, processed classification completely", async () => {
	const { run, repo } = setup({ auditFail: true });
	await rejects(run(), { status: 500, code: "DUPLICATE_AUDIT_FAILED" });
	const stored = repo.store.get(ids.candidate);
	assert.equal(stored.status, "successful");
	assert.equal(stored.duplicateOfPaymentId, null);
	assert.equal(stored.duplicateReconciliationStatus, null);
	assert.equal(stored.duplicateBusinessSnapshot, null);
	assert.equal(stored.businessProcessed, true);
});

test("a concurrent change to the processed flag causes a conflict instead of a stale classification", async () => {
	const { run, repo } = setup();
	repo.beforeMark = async () => { repo.store.get(ids.candidate).businessProcessed = false; };
	await rejects(run(), { status: 409, code: "DUPLICATE_CONFLICT" });
	assert.equal(repo.store.get(ids.candidate).status, "successful");
});

test("only the candidate payment record is written, nothing else", async () => {
	const { run, repo } = setup();
	await run();
	const allowed = new Set(["findById", "findByGatewayReference", "hasDuplicatesOf", "markAsDuplicate"]);
	for (const call of repo.calls) assert.ok(allowed.has(call), call);
});

test("staff, including staff with an explicit grant, cannot classify or preview", async () => {
	const staffActor = { id: ids.staff, role: "staff", permissions: ["payments:mark-duplicate"] };
	const { run, preview, snapshotOf, audit } = setup();
	const before = snapshotOf(ids.candidate);
	await rejects(run({}, staffActor), { status: 403 });
	await rejects(preview.execute({ actor: staffActor, paymentId: ids.candidate }), { status: 403 });
	assert.equal(snapshotOf(ids.candidate), before);
	assert.equal(audit.entries.length, 0);
});

test("preview reports eligibility and is read-only", async () => {
	const { preview, repo, snapshotOf } = setup();
	const before = [snapshotOf(ids.candidate), snapshotOf(ids.original)];
	const info = await preview.execute({ actor: superadmin, paymentId: ids.candidate });
	assert.equal(info.eligible, true);
	assert.equal(info.requiresAcknowledgement, true);
	assert.equal(info.reconciliationRequired, true);
	assert.equal(info.original, null);
	assert.ok(info.warnings.some((w) => w.code === "ALREADY_PROCESSED"));
	assert.deepEqual([snapshotOf(ids.candidate), snapshotOf(ids.original)], before);
	assert.ok(!repo.calls.includes("markAsDuplicate"));

	const refunded = setup({ candidate: { status: "refunded", businessProcessed: false } });
	assert.equal((await refunded.preview.execute({ actor: superadmin, paymentId: ids.candidate })).eligible, false);
});
