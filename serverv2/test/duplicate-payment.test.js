import test from "node:test";
import assert from "node:assert/strict";
import { MarkPaymentDuplicate } from "../src/modules/payment/usecases/admin/mark-payment-duplicate.usecase.js";
import { UpdatePaymentStatus } from "../src/modules/payment/usecases/admin/update-payment-status.usecase.js";
import { ProcessSuccessfulPayment } from "../src/modules/payment/usecases/system/process-successful-payment.usecase.js";
import { HandleWebhook } from "../src/modules/payment/usecases/system/handle-webhook.usecase.js";
import { VerifyPayment } from "../src/modules/payment/usecases/user/verify-payment.usecase.js";
import { markPaymentDuplicateSchema } from "../src/modules/payment/validators/payment.validators.js";
import { requirePermission } from "../src/infrastructure/middleware/rbac.middleware.js";
import { PaymentMapper } from "../src/modules/payment/mappers/payment.mapper.js";
import { PAYMENT_STATUSES, PAYMENT_STATUS_LIST, DUPLICATE_ELIGIBLE_STATUSES } from "../src/modules/payment/domain/payment.enum.js";
import { PERMISSION } from "../src/shared/constants/permissions.js";
import { ROLE_PERMISSIONS } from "../src/shared/constants/roles.js";
import { FakePaymentRepository, FakeAuditService, makePayment, makeOriginal, ids, superadmin, staff } from "./helpers/duplicate-payment.fixtures.js";

const valid = { originalReference: "REF-ORIG", reason: "Entered twice by mistake", confirmAccidentalDuplicate: true };

const setup = ({ candidate = {}, original = {}, extra = [], auditFail = false } = {}) => {
	const repo = new FakePaymentRepository([makePayment(candidate), makeOriginal(original), ...extra]);
	const audit = new FakeAuditService({ fail: auditFail });
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: audit });
	const run = (overrides = {}) => usecase.execute({ actor: superadmin, paymentId: ids.candidate, ...valid, ip: "10.0.0.1", userAgent: "test-agent", ...overrides });
	return { repo, audit, usecase, run };
};

const rejects = (promise, { status, code }) => assert.rejects(promise, (error) => {
	if (status) assert.equal(error.statusCode, status);
	if (code) assert.equal(error.code, code);
	return true;
});

test("status model keeps every existing status and adds duplicate", () => {
	for (const status of ["initiated", "pending", "successful", "failed", "expired", "refunded", "duplicate"]) {
		assert.ok(PAYMENT_STATUS_LIST.includes(status), status);
	}
	assert.deepEqual([...DUPLICATE_ELIGIBLE_STATUSES].sort(), ["expired", "failed", "initiated", "pending"]);
});

test("valid classification links the duplicate to the canonical payment", async () => {
	const { run, repo } = setup();
	const { payment, original } = await run();

	assert.equal(payment.status, PAYMENT_STATUSES.DUPLICATE);
	assert.equal(payment.duplicateOfPaymentId, ids.original);
	assert.equal(payment.duplicateReason, "Entered twice by mistake");
	assert.equal(payment.duplicatePreviousStatus, PAYMENT_STATUSES.PENDING);
	assert.equal(payment.duplicateMarkedBy, ids.superadmin);
	assert.ok(payment.duplicateMarkedAt instanceof Date);
	assert.equal(payment.gatewayReference, "REF-DUP");
	assert.equal(payment.amount.total, 15000);
	assert.equal(original.id, ids.original);
	assert.ok(repo.store.get(ids.candidate));
});

test("every eligible previous status can be classified and is recorded", async () => {
	for (const status of DUPLICATE_ELIGIBLE_STATUSES) {
		const { run } = setup({ candidate: { status } });
		const { payment } = await run();
		assert.equal(payment.duplicatePreviousStatus, status);
	}
});

test("canonical payment is not modified", async () => {
	const { run, repo } = setup();
	const before = JSON.stringify(repo.store.get(ids.original));
	await run();
	assert.equal(JSON.stringify(repo.store.get(ids.original)), before);
	assert.equal(repo.store.get(ids.original).status, PAYMENT_STATUSES.SUCCESSFUL);
});

test("only payment repository reads and the atomic mark are used, no other side effects", async () => {
	const { run, repo } = setup();
	await run();
	const allowed = new Set(["findById", "findByGatewayReference", "hasDuplicatesOf", "markAsDuplicate"]);
	for (const call of repo.calls) assert.ok(allowed.has(call), `unexpected repository call: ${call}`);
	assert.equal(new MarkPaymentDuplicate({ paymentRepository: repo, auditService: null }).constructor.length, 1);
	assert.deepEqual(Object.keys(new MarkPaymentDuplicate({ paymentRepository: repo, auditService: {} })).sort(), ["auditService", "paymentRepository"]);
});

test("original reference must be present and resolve to an existing payment", async () => {
	const { run } = setup();
	await rejects(run({ originalReference: "" }), { status: 400 });
	await rejects(run({ originalReference: "   " }), { status: 400 });
	await rejects(run({ originalReference: undefined }), { status: 400 });
	await rejects(run({ originalReference: "NO-SUCH-REF" }), { status: 404, code: "DUPLICATE_ORIGINAL_NOT_FOUND" });
});

test("unknown or malformed payment id is not found", async () => {
	const { run } = setup();
	await rejects(run({ paymentId: "not-an-id" }), { status: 404, code: "PAYMENT_NOT_FOUND" });
	await rejects(run({ paymentId: "64a0000000000000000009ff" }), { status: 404, code: "PAYMENT_NOT_FOUND" });
});

test("a payment cannot reference itself", async () => {
	const { run, repo } = setup();
	await rejects(run({ originalReference: "REF-DUP" }), { status: 400, code: "DUPLICATE_SELF_REFERENCE" });
	assert.equal(repo.store.get(ids.candidate).status, PAYMENT_STATUSES.PENDING);
});

test("original that is itself a duplicate is rejected, so chains and cycles cannot form", async () => {
	const { run } = setup({ original: { status: PAYMENT_STATUSES.DUPLICATE, duplicateOfPaymentId: ids.other, businessProcessed: false } });
	await rejects(run(), { status: 409, code: "DUPLICATE_INVALID_ORIGINAL" });
});

test("original must be a successful payment", async () => {
	for (const status of ["pending", "failed", "refunded"]) {
		const { run } = setup({ original: { status } });
		await rejects(run(), { status: 409, code: "DUPLICATE_INVALID_ORIGINAL" });
	}
});

test("a record that other duplicates already point to cannot become a duplicate", async () => {
	const { run } = setup({ extra: [makePayment({ id: ids.other, gatewayReference: "REF-OTHER", status: PAYMENT_STATUSES.DUPLICATE, duplicateOfPaymentId: ids.candidate })] });
	await rejects(run(), { status: 409, code: "DUPLICATE_CONFLICT" });
});

test("records for a different customer, account, plan, cycles, amount or gateway are rejected", async () => {
	const cases = {
		userId: { userId: ids.otherUser },
		accountId: { accountId: ids.otherAccount },
		planId: { planId: ids.other },
		cycles: { cycles: 2, amount: { total: 15000, base: 15000, discount: 0 } },
		amount: { amount: { total: 20000, base: 20000, discount: 0 } },
		gateway: { gateway: "cash" }
	};

	for (const [field, patch] of Object.entries(cases)) {
		const { run, repo } = setup({ original: patch });
		await assert.rejects(run(), (error) => {
			assert.equal(error.code, "DUPLICATE_RELATIONSHIP_MISMATCH");
			assert.ok(error.details.mismatched.includes(field), `${field} missing from ${error.details.mismatched}`);
			return true;
		});
		assert.equal(repo.store.get(ids.candidate).status, PAYMENT_STATUSES.PENDING);
	}
});

test("reason and explicit confirmation are required", async () => {
	const { run, repo } = setup();
	await rejects(run({ reason: "" }), { status: 400 });
	await rejects(run({ reason: "   " }), { status: 400 });
	await rejects(run({ reason: undefined }), { status: 400 });
	await rejects(run({ reason: "x".repeat(501) }), { status: 400 });
	await rejects(run({ confirmAccidentalDuplicate: false }), { status: 400 });
	await rejects(run({ confirmAccidentalDuplicate: "true" }), { status: 400 });
	await rejects(run({ confirmAccidentalDuplicate: undefined }), { status: 400 });
	assert.equal(repo.store.get(ids.candidate).status, PAYMENT_STATUSES.PENDING);
});

test("request schema enforces the same rules", () => {
	assert.equal(markPaymentDuplicateSchema.safeParse(valid).success, true);
	assert.equal(markPaymentDuplicateSchema.safeParse({ ...valid, reason: "  " }).success, false);
	assert.equal(markPaymentDuplicateSchema.safeParse({ ...valid, originalReference: "" }).success, false);
	assert.equal(markPaymentDuplicateSchema.safeParse({ ...valid, confirmAccidentalDuplicate: false }).success, false);
	assert.equal(markPaymentDuplicateSchema.safeParse({ ...valid, confirmAccidentalDuplicate: "true" }).success, false);
	assert.equal(markPaymentDuplicateSchema.safeParse({ originalReference: "R", reason: "r" }).success, false);
	assert.equal(markPaymentDuplicateSchema.safeParse({ ...valid, status: "successful" }).success, false);
});

test("use case enforces the permission itself", async () => {
	const { run, repo } = setup();
	await rejects(run({ actor: staff }), { status: 403 });
	await rejects(run({ actor: { id: ids.user, role: "customer", permissions: [] } }), { status: 403 });
	await rejects(run({ actor: { id: ids.staff, role: "staff", permissions: undefined } }), { status: 403 });
	await rejects(run({ actor: null }), { status: 403 });
	assert.equal(repo.store.get(ids.candidate).status, PAYMENT_STATUSES.PENDING);
});

test("only superadmin holds the permission by default", () => {
	assert.equal(PERMISSION.PAYMENT.MARK_DUPLICATE, "payments:mark-duplicate");
	assert.ok(ROLE_PERMISSIONS.superadmin.includes(PERMISSION.PAYMENT.MARK_DUPLICATE));
	assert.ok(!ROLE_PERMISSIONS.staff.includes(PERMISSION.PAYMENT.MARK_DUPLICATE));
	assert.ok(!ROLE_PERMISSIONS.customer.includes(PERMISSION.PAYMENT.MARK_DUPLICATE));
});

test("route middleware rejects staff and customers, allows superadmin", () => {
	const guard = requirePermission(PERMISSION.PAYMENT.MARK_DUPLICATE);
	const outcome = (user) => { let result; guard({ user }, {}, (error) => { result = error ?? "ok"; }); return result; };

	assert.equal(outcome(superadmin), "ok");
	assert.equal(outcome(staff).statusCode, 403);
	assert.equal(outcome({ role: "customer", permissions: [] }).statusCode, 403);
	assert.equal(outcome(undefined).statusCode, 401);
});

test("an already classified record cannot be reclassified or overwritten", async () => {
	const { run, repo } = setup();
	await run();
	await rejects(run(), { status: 409, code: "DUPLICATE_ALREADY_CLASSIFIED" });
	await rejects(run({ originalReference: "REF-OTHER" }), { status: 409, code: "DUPLICATE_ALREADY_CLASSIFIED" });
	assert.equal(repo.store.get(ids.candidate).duplicateOfPaymentId, ids.original);
});

test("concurrent identical requests create exactly one classification and one audit entry", async () => {
	const { run, repo, audit } = setup();
	const results = await Promise.allSettled([run(), run(), run()]);
	assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
	for (const failed of results.filter((r) => r.status === "rejected")) {
		assert.ok(["DUPLICATE_ALREADY_CLASSIFIED", "DUPLICATE_CONFLICT"].includes(failed.reason.code), failed.reason.code);
		assert.equal(failed.reason.statusCode, 409);
	}
	assert.equal(audit.entries.length, 1);
	assert.equal(repo.store.get(ids.candidate).status, PAYMENT_STATUSES.DUPLICATE);
});

test("business-processed records are blocked with a reconciliation message", async () => {
	const { run, repo } = setup({ candidate: { businessProcessed: true } });
	await assert.rejects(run(), (error) => {
		assert.equal(error.statusCode, 409);
		assert.equal(error.code, "DUPLICATE_ALREADY_PROCESSED");
		assert.match(error.message, /reconciliation/i);
		return true;
	});
	assert.equal(repo.store.get(ids.candidate).status, PAYMENT_STATUSES.PENDING);
});

test("successful and refunded records are not eligible, so a genuine second charge stays a normal payment", async () => {
	for (const status of ["successful", "refunded"]) {
		const { run, repo } = setup({ candidate: { status, businessProcessed: false } });
		await rejects(run(), { status: 409, code: "DUPLICATE_STATUS_NOT_ELIGIBLE" });
		assert.equal(repo.store.get(ids.candidate).status, status);
	}
});

test("audit entry captures actor, both payments, statuses, reason, time and request details", async () => {
	const { run, audit } = setup();
	await run();
	assert.equal(audit.entries.length, 1);
	const entry = audit.entries[0];

	assert.equal(entry.actorId, ids.superadmin);
	assert.equal(entry.action, "payment.mark_duplicate");
	assert.equal(entry.entity, "Payment");
	assert.equal(entry.entityId, ids.candidate);
	assert.equal(entry.ip, "10.0.0.1");
	assert.equal(entry.userAgent, "test-agent");
	assert.deepEqual(entry.oldValue, { status: "pending" });
	assert.equal(entry.newValue.status, "duplicate");
	assert.equal(entry.metadata.duplicatePaymentId, ids.candidate);
	assert.equal(entry.metadata.duplicateReference, "REF-DUP");
	assert.equal(entry.metadata.originalPaymentId, ids.original);
	assert.equal(entry.metadata.originalReference, "REF-ORIG");
	assert.equal(entry.metadata.previousStatus, "pending");
	assert.equal(entry.metadata.newStatus, "duplicate");
	assert.equal(entry.metadata.reason, "Entered twice by mistake");
	assert.equal(entry.metadata.confirmedAccidentalDuplicate, true);
	assert.ok(!Number.isNaN(Date.parse(entry.metadata.classifiedAt)));
});

test("if the audit record cannot be written the classification is reverted", async () => {
	const { run, repo } = setup({ auditFail: true });
	await rejects(run(), { status: 500, code: "DUPLICATE_AUDIT_FAILED" });
	const restored = repo.store.get(ids.candidate);
	assert.equal(restored.status, PAYMENT_STATUSES.PENDING);
	assert.equal(restored.duplicateOfPaymentId, null);
	assert.equal(restored.duplicateReason, null);
	assert.equal(restored.duplicateMarkedBy, null);
});

test("if the original stops being valid during the request the classification is reverted", async () => {
	const { run, repo, audit } = setup();
	repo.afterMark = async () => { repo.store.get(ids.original).status = PAYMENT_STATUSES.REFUNDED; };
	await rejects(run(), { status: 409, code: "DUPLICATE_CONFLICT" });
	assert.equal(repo.store.get(ids.candidate).status, PAYMENT_STATUSES.PENDING);
	assert.equal(audit.entries.length, 0);
});

test("missing audit service fails closed", async () => {
	const repo = new FakePaymentRepository([makePayment(), makeOriginal()]);
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: null });
	await rejects(usecase.execute({ actor: superadmin, paymentId: ids.candidate, ...valid }), { status: 500 });
	assert.equal(repo.store.get(ids.candidate).status, PAYMENT_STATUSES.PENDING);
});

test("a duplicate record can never enter successful-payment processing", async () => {
	const duplicate = makePayment({ status: PAYMENT_STATUSES.DUPLICATE, duplicateOfPaymentId: ids.original });
	let claimed = false;
	const processor = new ProcessSuccessfulPayment({ paymentRepository: { claimForProcessing: async () => { claimed = true; return null; } } });

	await rejects(processor.execute({ payment: duplicate, gatewayData: {} }), { status: 409, code: "PAYMENT_MARKED_DUPLICATE" });
	assert.equal(claimed, false);
});

test("a gateway webhook for a duplicate record is acknowledged and ignored", async () => {
	const duplicate = makePayment({ status: PAYMENT_STATUSES.DUPLICATE, duplicateOfPaymentId: ids.original });
	let processed = false;
	let updated = false;

	const handler = new HandleWebhook({
		paymentRepository: { findByGatewayReference: async () => duplicate, update: async () => { updated = true; } },
		paymentGatewayRegistry: {
			get: () => ({
				verifyWebhookSignature: () => true,
				parseWebhookEvent: () => ({ kind: "payment", reference: "REF-DUP", status: "successful", amountKobo: 1500000 })
			})
		},
		processSuccessfulPayment: { execute: async () => { processed = true; } },
		auditService: null
	});

	const result = await handler.execute({ gateway: "paystack", rawBody: "{}", signature: "s", payload: { event: "charge.success", data: {} } });
	assert.equal(result.handled, false);
	assert.equal(result.reason, "payment_marked_duplicate");
	assert.equal(processed, false);

	const failed = new HandleWebhook({
		paymentRepository: { findByGatewayReference: async () => duplicate, update: async () => { updated = true; } },
		paymentGatewayRegistry: { get: () => ({ verifyWebhookSignature: () => true, parseWebhookEvent: () => ({ kind: "payment", reference: "REF-DUP", status: "failed" }) }) },
		processSuccessfulPayment: { execute: async () => { processed = true; } },
		auditService: null
	});
	await failed.execute({ gateway: "paystack", rawBody: "{}", signature: "s", payload: {} });
	assert.equal(updated, false);
});

test("admin manual status updates cannot change a duplicate record", async () => {
	const duplicate = makePayment({ status: PAYMENT_STATUSES.DUPLICATE, duplicateOfPaymentId: ids.original });
	let processed = false;
	const usecase = new UpdatePaymentStatus({
		paymentRepository: { findById: async () => duplicate, update: async () => { throw new Error("must not update"); } },
		processSuccessfulPayment: { execute: async () => { processed = true; } },
		auditService: null
	});

	for (const status of ["successful", "failed", "expired"]) {
		await rejects(usecase.execute({ actorId: ids.staff, paymentId: ids.candidate, status }), { status: 409, code: "PAYMENT_MARKED_DUPLICATE" });
	}
	assert.equal(processed, false);
});

test("customers cannot retrieve a duplicate record by reference", async () => {
	const duplicate = makePayment({ status: PAYMENT_STATUSES.DUPLICATE, duplicateOfPaymentId: ids.original });
	let verified = false;
	const usecase = new VerifyPayment({
		paymentRepository: { findByGatewayReference: async () => duplicate },
		paymentGatewayRegistry: { get: () => { verified = true; } },
		processSuccessfulPayment: { execute: async () => { verified = true; } }
	});

	await rejects(usecase.execute({ userId: ids.user, reference: "REF-DUP" }), { status: 404, code: "PAYMENT_NOT_FOUND" });
	assert.equal(verified, false);
});

test("duplicate fields survive the mapper round trip", () => {
	const markedAt = new Date("2026-12-20T10:00:00Z");
	const domain = PaymentMapper.toDomain({
		_id: ids.candidate, userId: ids.user, accountId: ids.account, planId: ids.plan, actionType: "renewal",
		amount: { total: 15000, base: 15000, discount: 0 }, cycles: 1, currency: "NGN", gateway: "paystack", status: "duplicate",
		duplicateOfPaymentId: { toString: () => ids.original }, duplicateReason: "twice", duplicatePreviousStatus: "pending",
		duplicateMarkedBy: { toString: () => ids.superadmin }, duplicateMarkedAt: markedAt
	});

	assert.equal(domain.status, "duplicate");
	assert.equal(domain.duplicateOfPaymentId, ids.original);
	assert.equal(domain.duplicateMarkedBy, ids.superadmin);
	assert.equal(domain.toJSON().duplicateReason, "twice");

	const persisted = PaymentMapper.toPersistence(domain);
	assert.equal(persisted.duplicateOfPaymentId, ids.original);
	assert.equal(persisted.duplicatePreviousStatus, "pending");
});
