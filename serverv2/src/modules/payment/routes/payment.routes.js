import { Router } from "express";
import asyncHandler from "express-async-handler";
import { container } from "../../../container/index.js";
import { validate } from "../../../infrastructure/middleware/validate.middleware.js";
import { requireStaff, requirePermission } from "../../../infrastructure/middleware/rbac.middleware.js";
import { PERMISSION } from "../../../shared/constants/permissions.js";
import { initiatePaymentSchema, recordPaymentSchema, updatePaymentStatusSchema, savedCardPaymentSchema, markPaymentDuplicateSchema } from "../validators/payment.validators.js";

const router = Router();

const authenticate = container.resolve("authenticate");
const paymentController = container.resolve("paymentController");
const webhookController = container.resolve("webhookController");
const adminController = container.resolve("paymentAdminController");

// Webhooks: no auth (gateway calls this directly), must stay outside authenticate
router.post("/webhooks/paystack", asyncHandler(webhookController.paystack));

router.use(authenticate);

router.post("/", validate(initiatePaymentSchema), asyncHandler(paymentController.initiatePayment));
router.post("/saved-card", validate(savedCardPaymentSchema), asyncHandler(paymentController.payWithSavedCard));
router.get("/cards", asyncHandler(paymentController.getMyCards));
router.patch("/cards/:id/default", asyncHandler(paymentController.setDefaultCard));
router.delete("/cards/:id", asyncHandler(paymentController.removeCard));
router.get("/verify/:reference", asyncHandler(paymentController.verifyPayment));
router.get("/me", asyncHandler(paymentController.getMyPayments));

const adminRouter = Router();
adminRouter.use(requireStaff);
adminRouter.get("/", asyncHandler(adminController.getAllPayments));
adminRouter.post("/record", validate(recordPaymentSchema), asyncHandler(adminController.recordPayment));
adminRouter.get("/:id", asyncHandler(adminController.getPaymentById));
adminRouter.get("/:id/duplicate-preview", requirePermission(PERMISSION.PAYMENT.MARK_DUPLICATE), asyncHandler(adminController.previewDuplicate));
adminRouter.post("/:id/mark-duplicate", requirePermission(PERMISSION.PAYMENT.MARK_DUPLICATE), validate(markPaymentDuplicateSchema), asyncHandler(adminController.markDuplicate));
adminRouter.patch("/:id/status", validate(updatePaymentStatusSchema), asyncHandler(adminController.updatePaymentStatus));
router.use("/admin", adminRouter);

export default router;