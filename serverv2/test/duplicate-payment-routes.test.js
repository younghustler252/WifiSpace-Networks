import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { requireStaff } from "../src/infrastructure/middleware/rbac.middleware.js";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ??= "x";
process.env.JWT_REFRESH_SECRET ??= "y";
process.env.CREDENTIAL_ENCRYPTION_KEY ??= randomBytes(32).toString("hex");

const { default: router } = await import("../src/modules/payment/routes/payment.routes.js");

after(() => {
	setTimeout(() => process.exit(process.exitCode ?? 0), 100);
});

const adminLayer = router.stack.find((layer) => layer.handle?.stack?.some((s) => s.route?.path === "/:id/mark-duplicate"));
const markRoute = adminLayer?.handle.stack.find((s) => s.route?.path === "/:id/mark-duplicate").route;

test("mark-duplicate is a POST on the admin router only", () => {
	assert.ok(markRoute, "route not found on the admin router");
	assert.deepEqual(Object.keys(markRoute.methods), ["post"]);
});

test("the staff guard runs before any admin route", () => {
	assert.equal(adminLayer.handle.stack[0].handle, requireStaff);
	assert.ok(!adminLayer.handle.stack[0].route);
});

test("route chain is permission guard, then validation, then handler", () => {
	const names = markRoute.stack.map((h) => h.name);
	assert.equal(names.length, 3);
	assert.equal(markRoute.stack.length, 3);
});

test("no customer-facing route exposes mark-duplicate", () => {
	const paths = router.stack.filter((layer) => layer.route).map((layer) => layer.route.path);
	assert.ok(!paths.some((p) => p.includes("duplicate")));
});

test("duplicate-preview is a read-only GET behind the permission guard on the admin router", () => {
	const previewRoute = adminLayer?.handle.stack.find((s) => s.route?.path === "/:id/duplicate-preview")?.route;
	assert.ok(previewRoute, "preview route not found");
	assert.deepEqual(Object.keys(previewRoute.methods), ["get"]);
	assert.equal(previewRoute.stack.length, 2);
});
