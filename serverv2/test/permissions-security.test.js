import test from "node:test";
import assert from "node:assert/strict";
import { userHasPermission } from "../src/shared/utils/permissions.js";
import { requirePermission, requireStaff } from "../src/infrastructure/middleware/rbac.middleware.js";
import { ROLE_PERMISSIONS } from "../src/shared/constants/roles.js";
import { PERMISSION } from "../src/shared/constants/permissions.js";

const P = PERMISSION.PAYMENT.MARK_DUPLICATE;
const user = (role, permissions) => ({ id: "u1", role, permissions });

test("default superadmin permissions grant it, default staff and customer permissions do not", () => {
	assert.equal(userHasPermission(user("superadmin", ROLE_PERMISSIONS.superadmin), P), true);
	assert.equal(userHasPermission(user("staff", ROLE_PERMISSIONS.staff), P), false);
	assert.equal(userHasPermission(user("customer", ROLE_PERMISSIONS.customer), P), false);
});

test("existing superadmin with a stored non-empty list containing * is still granted", () => {
	assert.equal(userHasPermission(user("superadmin", ["*", "plan:create"]), P), true);
});

test("staff with a stored custom list lacking the permission is denied", () => {
	assert.equal(userHasPermission(user("staff", ["user:read", "payment:view"]), P), false);
	assert.equal(userHasPermission(user("superadmin", ["user:read"]), P), false);
});

test("staff can only hold it through an explicit grant, never through *", () => {
	assert.equal(userHasPermission(user("staff", [P]), P), true);
	assert.equal(userHasPermission(user("staff", ["*"]), P), false);
});

test("a demoted superadmin with a stale stored * does not keep access", () => {
	assert.equal(userHasPermission(user("staff", ["*", "plan:create"]), P), false);
	assert.equal(userHasPermission(user("customer", ["*"]), P), false);
});

test("customers are denied even if their stored list somehow contains the permission", () => {
	assert.equal(userHasPermission(user("customer", [P, "*"]), P), false);
});

test("missing, null or malformed permission data is denied", () => {
	for (const u of [null, undefined, {}, user("superadmin", undefined), user("superadmin", null), user("superadmin", "*")]) {
		assert.equal(userHasPermission(u, P), false);
	}
});

test("similar permission strings do not match", () => {
	assert.equal(userHasPermission(user("staff", ["payment:mark-duplicate", "payments:mark-duplicates", "payments:mark"]), P), false);
});

test("requireStaff blocks customers before the permission middleware is reached", () => {
	let result;
	requireStaff({ user: user("customer", [P, "*"]) }, {}, (error) => { result = error ?? "ok"; });
	assert.equal(result.statusCode, 403);
});

test("requirePermission end-to-end outcomes", () => {
	const guard = requirePermission(P);
	const run = (u) => { let r; guard({ user: u }, {}, (e) => { r = e ?? "ok"; }); return r; };
	assert.equal(run(user("superadmin", ["*"])), "ok");
	assert.equal(run(user("staff", ["*"])).statusCode, 403);
	assert.equal(run(user("customer", [])).statusCode, 403);
	assert.equal(run(null).statusCode, 401);
});
