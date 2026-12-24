import mongoose from "mongoose";
import {
	PAYMENT_STATUSES,
	PAYMENT_GATEWAYS,
	PAYMENT_ACTIONS,
	DUPLICATE_RECONCILIATION_STATUS_LIST
} from "../domain/payment.enum.js";

const PaymentSchema = new mongoose.Schema(
	{
		// ===========================
		// RELATIONSHIPS
		// ===========================
		userId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "User",
			required: true,
			index: true
		},

		accountId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Account",
			required: true,
			index: true
		},

		subscriptionId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Subscription"
		},

		// ===========================
		// ACTION TYPE
		// ===========================
		actionType: {
			type: String,
			enum: PAYMENT_ACTIONS, // now includes "downgrade"
			required: true
		},

		// ===========================
		// MONEY (CLEAN + FUTURE PROOF)
		// ===========================
		amount: {
			total: {
				type: Number,
				required: true,
				min: 0
			},
			base: {
				type: Number,
				required: true,
				min: 0
			},
			discount: {
				type: Number,
				default: 0
			}
		},

		currency: {
			type: String,
			default: "NGN"
		},

		// ===========================
		// PAYMENT STATE
		// ===========================
		status: {
			type: String,
			enum: PAYMENT_STATUSES,
			default: "initiated",
			index: true
		},

		
		paymentChannel: {
			type: String,
			trim: true,
			default: null
		},

		gateway: {
			type: String,
			enum: PAYMENT_GATEWAYS,
			default: "paystack"
		},

		gatewayReference: {
			type: String,
			unique: true,
			sparse: true,
			index: true
		},

		// ===========================
		// SAFETY (CRITICAL FOR ISP)
		// ===========================
		idempotencyKey: {
			type: String,
			unique: true,
			sparse: true,
			index: true
		},

		// Held while one worker applies the payment. Only the token holder may
		// renew, release or complete.
		processingLockedAt: { type: Date, default: null },
		processingLockToken: { type: String, default: null },
		businessProcessed: {
			type: Boolean,
			default: false
		},

		// ===========================
		// DUPLICATE CLASSIFICATION
		// ===========================
		duplicateOfPaymentId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Payment",
			default: null
		},
		duplicateReason: { type: String, default: null },
		duplicatePreviousStatus: {
			type: String,
			enum: [...Object.values(PAYMENT_STATUSES), null],
			default: null
		},
		duplicateMarkedBy: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "User",
			default: null
		},
		duplicateMarkedAt: { type: Date, default: null },
		duplicateReconciliationStatus: { type: String, enum: [...DUPLICATE_RECONCILIATION_STATUS_LIST, null], default: null },
		duplicateBusinessSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
		// ===========================
		// PLAN REFERENCE
		// ===========================
		planId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Plan"
		},
		cycles: {
			type: Number,
			default: 1,
			min: 1
		},

		// ===========================
		// GATEWAY RESPONSE
		// ===========================
		metadata: {
			type: mongoose.Schema.Types.Mixed,
			default: {}
		},

		// ===========================
		// TIMING
		// ===========================
		paymentDate: {
			type: Date,
			default: Date.now
		},

		processedAt: Date,
		failedAt: Date,
		failureReason: String
	},
	{
		timestamps: true
	}
);

// ===========================
// INDEXES
// ===========================
PaymentSchema.index({ userId: 1, status: 1 });
PaymentSchema.index({ accountId: 1, createdAt: -1 });
PaymentSchema.index(
	{ duplicateOfPaymentId: 1 },
	{ partialFilterExpression: { duplicateOfPaymentId: { $type: "objectId" } } }
);

export default mongoose.model("Payment", PaymentSchema);