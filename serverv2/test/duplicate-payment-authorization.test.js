import test from "node:test";
import assert from "node:assert/strict";
import { MarkPaymentDuplicate } from "../src/modules/payment/usecases/admin/mark-payment-duplicate.usecase.js";
import { requirePermission } from "../src/infrastructure/middleware/rbac.middleware.js";
import { PAYMENT_STATUSES } from "../src/modules/payment/domain/payment.enum.js";
import { PERMISSION } from "../src/shared/constants/permissions.js";
import { FakePaymentRepository, FakeAuditService, makePayment, makeOriginal, makeAssessment, ids, superadmin } from "./helpers/duplicate-payment.fixtures.js";

const P = PERMISSION.PAYMENT.MARK_DUPLICATE;
const body = { originalReference: "REF-ORIG", reason: "Entered twice by mistake", confirmAccidentalDuplicate: true };

const setup = () => {
	const repo = new FakePaymentRepository([makePayment(), makeOriginal()]);
	const audit = new FakeAuditService();
	const usecase = new MarkPaymentDuplicate({ paymentRepository: repo, auditService: audit, duplicateAssessmentService: makeAssessment() });
	const snapshot = () => JSON.stringify([...repo.store.entries()]);
	return { repo, audit, snapshot, run: (actor) => usecase.execute({ actor, paymentId: ids.candidate, ...body }) };
};

const actors = {
	"staff with the explicit permission": { id: "staff-1", role: "staff", permissions: [P] },
	"staff with the explicit permission and a wildcard": { id: "staff-2", role: "staff", permissions: [P, "*"] },
	"customer with the explicit permission": { id: "cust-1", role: "customer", permissions: [P, "*"] },
	"user with an unknown role": { id: "x-1", role: "support", permissions: [P, "*"] },
	"actor without an id": { role: "superadmin", permissions: ["*", P] },
	"no actor": null,
};

test("superadmin with the permission can mark an eligible payment", async () => {
	const { run, repo, audit } = setup();
	const { payment } = await run(superadmin);
	assert.equal(payment.status, PAYMENT_STATUSES.DUPLICATE);
	assert.equal(repo.store.get(ids.candidate).status, PAYMENT_STATUSES.DUPLICATE);
	assert.equal(audit.entries.length, 1);
});

for (const [label, actor] of Object.entries(actors)) {
	test(`use case rejects ${label} and modifies nothing`, async () => {
		const { run, snapshot, audit } = setup();
		const before = snapshot();
		await assert.rejects(run(actor), (error) => error.statusCode === 403);
		assert.equal(snapshot(), before);
		assert.equal(audit.entries.length, 0);
	});
}

test("route guard rejects staff even with the explicit permission and admits superadmin", () => {
	const guard = requirePermission(P);
	const outcome = (user) => { let result; guard({ user }, {}, (error) => { result = error ?? "ok"; }); return result; };
	assert.equal(outcome(actors["staff with the explicit permission"]).statusCode, 403);
	assert.equal(outcome(actors["staff with the explicit permission and a wildcard"]).statusCode, 403);
	assert.equal(outcome(actors["customer with the explicit permission"]).statusCode, 403);
	assert.equal(outcome(null).statusCode, 401);
	assert.equal(outcome(superadmin), "ok");
});

test("default role permission lists give staff nothing for this action", async () => {
	const { ROLE_PERMISSIONS } = await import("../src/shared/constants/roles.js");
	assert.ok(!ROLE_PERMISSIONS.staff.includes(P));
	assert.ok(!(ROLE_PERMISSIONS.customer ?? []).includes(P));
	assert.ok(ROLE_PERMISSIONS.superadmin.includes(P));
});
