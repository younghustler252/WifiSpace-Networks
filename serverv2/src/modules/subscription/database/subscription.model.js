import mongoose from "mongoose";
import { SERVICE_TYPE_LIST } from "../../../shared/constants/service-type.enum.js";
import { DURATION_UNIT_LIST } from "../../plan/domain/plan.enum.js";
import { SUBSCRIPTION_STATUS_LIST, SUBSCRIPTION_EVENT_LIST, RENEWAL_STRATEGY_LIST, MIKROTIK_SYNC_STATUS_LIST, DISCONNECTION_STATUS_LIST } from "../domain/subscription.enum.js";

// Whether the router access of a canceled subscription was actually removed.
const disconnectionSchema = new mongoose.Schema(
	{
		status: { type: String, enum: DISCONNECTION_STATUS_LIST, required: true },
		reason: { type: String, default: null },
		requestId: { type: String, required: true },
		// Stays the same across retries; requestId changes per attempt.
		originRequestId: { type: String, default: null },
		// touched: this cancellation disabled, or began disabling, an enabled user.
		routers: [{ _id: false, routerId: String, name: String, outcome: String, error: String, touched: Boolean, confirmedAt: Date }],
		requestedAt: Date,
		holdsWhileExpiresAt: { type: Date, default: null },
		completedAt: Date
	},
	{ _id: false }
);

const subscriptionSchema = new mongoose.Schema(
	{
		accountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account", required: true },
		userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
		planId: { type: mongoose.Schema.Types.ObjectId, ref: "Plan", required: true },

		status: { type: String, enum: SUBSCRIPTION_STATUS_LIST, default: "pending", index: true },

		planSnapshot: {
			name: { type: String, required: true },
			serviceType: { type: String, enum: SERVICE_TYPE_LIST, required: true },
			price: { type: Number, required: true },
			durationValue: { type: Number, required: true },
			durationUnit: { type: String, enum: DURATION_UNIT_LIST, required: true },
			speedRate: String,
			mikrotikProfile: String,
			ipoeProfile: { type: String, default: null },
			devicesAllowed: { type: Number, default: 1 },
			gracePeriodDays: { type: Number, default: 0 }
		},

		cycles: { type: Number, default: 1, min: 1 },
		totalAmount: { type: Number, required: true },

		startsAt: Date,
		expiresAt: {
			type: Date,
			default: null,
			required: function () {
				return this.status === "active";
			}
		},
		graceEndsAt: Date,
		activatedAt: Date,
		expiredAt: Date,
		currentPeriodStart: Date,
		currentPeriodEnd: Date,

		renewalStrategy: { type: String, enum: RENEWAL_STRATEGY_LIST, default: "manual", index: true },
		autoRenewEnabled: { type: Boolean, default: false, index: true },
		nextRenewalDate: { type: Date, index: true },
		autoRenewMethod: { type: String, enum: ["wallet", "card", "wallet_then_card"], default: "wallet" },
		autoRenewCardId: { type: mongoose.Schema.Types.ObjectId, ref: "SavedCard", default: null },
		autoRenewAttempts: { type: Number, default: 0 },
		lastAutoRenewAttemptAt: { type: Date, default: null },
		lastAutoRenewError: { type: String, default: null },
		autoRenewFailureNotifiedAt: { type: Date, default: null },
		lastRenewedAt: Date,

		lastPaymentId: { type: mongoose.Schema.Types.ObjectId, ref: "Payment" },
		lastPaymentDate: Date,
		lastPaymentAmount: Number,

		suspendedAt: Date,
		totalSuspendedDuration: { type: Number, default: 0 },
		suspensionReason: String,

		canceledAt: Date,
		cancellationReason: String,
		// Payments already counted into the validity. Written together with it.
		appliedPaymentIds: { type: [String], default: [], index: true },
		disconnection: { type: disconnectionSchema, default: null },

		bonusDays: { type: Number, default: 0 },
		manualAdjustmentDays: { type: Number, default: 0 },

		mikrotikStatus: { type: String, enum: MIKROTIK_SYNC_STATUS_LIST, default: "pending", index: true },
		mikrotikLastSyncAt: Date,
		mikrotikError: String,

		remindersSent: { type: [Number], default: [] },

		events: [{
			type: { type: String, enum: SUBSCRIPTION_EVENT_LIST },
			date: { type: Date, default: Date.now },
			metadata: mongoose.Schema.Types.Mixed
		}]
	},
	{ timestamps: true }
);

subscriptionSchema.index({ accountId: 1 }, { unique: true, partialFilterExpression: { status: "active" } });
subscriptionSchema.index({ autoRenewEnabled: 1, nextRenewalDate: 1, status: 1 });
subscriptionSchema.index({ expiresAt: 1 });

export default mongoose.model("Subscription", subscriptionSchema);