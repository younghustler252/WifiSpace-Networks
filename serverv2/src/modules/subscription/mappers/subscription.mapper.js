import { Subscription } from "../domain/subscription.entity.js";

const FIELDS = [
	"accountId", "userId", "planId", "status", "planSnapshot", "cycles", "totalAmount",
	"startsAt", "expiresAt", "graceEndsAt", "activatedAt", "expiredAt", "currentPeriodStart", "currentPeriodEnd",
	"renewalStrategy", "autoRenewEnabled", "nextRenewalDate", "lastRenewedAt",
	"autoRenewMethod", "autoRenewAttempts", "lastAutoRenewAttemptAt", "lastAutoRenewError", "autoRenewFailureNotifiedAt",
	"lastPaymentDate", "lastPaymentAmount", "suspendedAt", "totalSuspendedDuration", "suspensionReason",
	"canceledAt", "cancellationReason", "bonusDays", "manualAdjustmentDays",
	"mikrotikStatus", "mikrotikLastSyncAt", "mikrotikError", "remindersSent", "events"
];

export class SubscriptionMapper {
	static toDomain(raw) {
		if (!raw) return null;
		const data = { id: raw._id?.toString() || raw.id, lastPaymentId: raw.lastPaymentId?.toString() ?? null };
		for (const f of FIELDS) data[f] = raw[f];
		data.accountId = raw.accountId?.toString();
		data.userId = raw.userId?.toString();
		data.planId = raw.planId?.toString();
		data.autoRenewCardId = raw.autoRenewCardId?.toString() ?? null;
		// Read only: written by the dedicated repository methods, so a stale
		// whole-record update can never overwrite it.
		data.disconnection = raw.disconnection ?? null;
		data.createdAt = raw.createdAt;
		data.updatedAt = raw.updatedAt;
		return new Subscription(data);
	}

	static toPersistence(sub) {
		const data = { lastPaymentId: sub.lastPaymentId, autoRenewCardId: sub.autoRenewCardId ?? null };
		for (const f of FIELDS) data[f] = sub[f];
		return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
	}
}