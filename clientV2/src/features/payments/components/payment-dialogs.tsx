"use client";

import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { Can } from "@/components/shared/can";
import { Button } from "@/components/ui/button";
import { isAmbiguousFailure, settleFailure } from "@/lib/api/failure";
import { useDuplicatePreview, useMarkPaymentDuplicate, useReversePayment } from "../hooks/use-payments";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { ReconciliationBadge } from "./reconciliation-badge";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { DetailList } from "@/components/shared/detail-list";
import { Notice } from "@/components/shared/notice";
import { StatusBadge } from "@/components/shared/status-badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EntityActivityCard } from "@/features/audit/components/entity-activity-card";
import { UserNameCell } from "@/features/users/components/user-name-cell";
import { formatCurrency, formatDateTime, humanize } from "@/lib/format";
import { LINK_CONFIDENCE_LABELS, SETTABLE_STATUS_OPTIONS } from "../constants";
import { useAdminPaymentDetail, useUpdatePaymentStatus } from "../hooks/use-payments";
import { ApiErrorResponse } from "@/types/api-response";
import { canOfferMarkDuplicate, getProvisioning, paymentDateOf, paymentDiscount, paymentTotal } from "../lib/payment-helpers";
import { PayerCell } from "./payer-cell";
import type { AdminPayment, SettablePaymentStatus } from "../types/payments.types";

interface PaymentDialogProps {
	payment: AdminPayment;
	onClose: () => void;
}

function OriginalPaymentRow({ id, onView }: { id: string; onView: (payment: AdminPayment) => void }) {
	const original = useAdminPaymentDetail(id);
	const found = original.data?.payment;

	if (original.isLoading) return <span className="text-muted-foreground">Loading…</span>;
	if (!found) return <span className="text-mono text-[12px] text-muted-foreground">…{id.slice(-8)}</span>;

	return (
		<span className="inline-flex flex-wrap items-center justify-end gap-2">
			<span className="text-mono text-[12px]">{found.gatewayReference}</span>
			<button type="button" className="text-signal hover:underline" onClick={() => onView(found)}>
				View original →
			</button>
		</span>
	);
}

export function PaymentDetailsDialog({ payment, onClose }: PaymentDialogProps) {
	const [reversing, setReversing] = useState(false);
	const [marking, setMarking] = useState(false);
	const [viewingOriginal, setViewingOriginal] = useState<AdminPayment | null>(null);
	const detail = useAdminPaymentDetail(payment.id);
	const full = detail.data?.payment ?? payment;
	const router = detail.data?.router ?? null;
	const provisioning = getProvisioning(full);
	const date = paymentDateOf(full);
	const discount = paymentDiscount(full);
	const note = typeof full.metadata?.note === "string" ? full.metadata.note : null;
	const isDuplicate = full.status === "duplicate";


	const routerLabel = router
		? [router.name, router.location].filter(Boolean).join(" · ")
		: detail.isLoading && provisioning?.routerId
			? "Loading…"
			: provisioning?.routerId
				? `…${provisioning.routerId.slice(-6)}`
				: null;

	const rows = [
		{ label: "Reference", value: <span className="text-mono text-[12px]">{full.gatewayReference}</span> },
		{ label: "Customer", value: <PayerCell payment={full} /> },
		...(full.account?.wsnId ? [{ label: "Account", value: <span className="text-mono">{full.account.wsnId}</span> }] : []),
		...(full.plan?.name ? [{ label: "Plan", value: full.plan.name }] : []),
		{ label: "Amount", value: <span className="text-mono">{formatCurrency(paymentTotal(full))}</span> },
		...(discount > 0 ? [{ label: "Discount", value: formatCurrency(discount) }] : []),
		{ label: "Method", value: humanize(full.paymentChannel ?? full.gateway) },
		{ label: "Status", value: <span className="inline-flex flex-wrap items-center justify-end"><StatusBadge status={full.status} /><ReconciliationBadge payment={full} /></span> },
		{ label: "Date", value: date ? formatDateTime(date) : "—" },
		...(full.cycles ? [{ label: "Cycles", value: String(full.cycles) }] : []),
		...(full.actionType ? [{ label: "Type", value: humanize(full.actionType) }] : []),
		{ label: "Plan activated", value: full.businessProcessed ? "Yes" : "No" },
		...(routerLabel ? [{ label: "Paid at", value: routerLabel }] : []),
		...(provisioning?.macAddress ? [{ label: "Device", value: <span className="text-mono">{provisioning.macAddress}</span> }] : []),
		...(provisioning?.ipAddress ? [{ label: "IP address", value: <span className="text-mono">{provisioning.ipAddress}</span> }] : []),
		...(isDuplicate
			? [
					{
						label: "Original payment",
						value: full.duplicateOfPaymentId ? <OriginalPaymentRow id={full.duplicateOfPaymentId} onView={setViewingOriginal} /> : "—",
					},
					{ label: "Duplicate reason", value: full.duplicateReason ?? "—" },
					...(full.duplicatePreviousStatus ? [{ label: "Status before", value: humanize(full.duplicatePreviousStatus) }] : []),
					{ label: "Marked by", value: <UserNameCell userId={full.duplicateMarkedBy ?? undefined} /> },
					{ label: "Marked on", value: full.duplicateMarkedAt ? formatDateTime(full.duplicateMarkedAt) : "—" },
					...(full.duplicateReconciliationStatus === "required"
						? [
								{ label: "Reconciliation", value: "Required" },
								...(full.duplicateBusinessSnapshot?.linkConfidence
									? [{ label: "Subscription link", value: LINK_CONFIDENCE_LABELS[full.duplicateBusinessSnapshot.linkConfidence] ?? full.duplicateBusinessSnapshot.linkConfidence }]
									: []),
								...(full.duplicateBusinessSnapshot?.walletPaid ? [{ label: "Paid from wallet", value: "Yes" }] : []),
								...(full.duplicateBusinessSnapshot?.subscriptionId
									? [{ label: "Linked subscription", value: <Link href={`/admin/subscriptions/${full.duplicateBusinessSnapshot.subscriptionId}`} className="text-signal hover:underline" onClick={onClose}>View subscription →</Link> }]
									: []),
							]
						: []),
				]
			: []),
		...(full.failureReason ? [{ label: "Failure reason", value: full.failureReason }] : []),
		...(note ? [{ label: "Note", value: note }] : []),
		...(full.subscriptionId
			? [
					{
						label: "Subscription",
						value: (
							<Link href={`/admin/subscriptions/${full.subscriptionId}`} className="text-signal hover:underline" onClick={onClose}>
								View subscription →
							</Link>
						),
					},
				]
			: []),
	];

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="max-h-[90svh] overflow-y-auto">
				<DialogHeader>
					<DialogTitle>Payment details</DialogTitle>
					<DialogDescription>Everything we have on this payment.</DialogDescription>
				</DialogHeader>
				<DetailList rows={rows} />
				{isDuplicate && full.duplicateReconciliationStatus === "required" && (
					<Notice
						tone="warning"
						title="Reconciliation required"
						text={`This record was already processed${full.duplicateBusinessSnapshot?.walletPaid ? " and paid from a wallet" : ""}. The customer's subscription${full.duplicateBusinessSnapshot?.walletPaid ? " and wallet have" : " has"} not been corrected. Review any extra subscription period, provisioning action or wallet debit separately.${full.duplicateBusinessSnapshot?.manualReviewRequired ? " The link to the subscription could not be confirmed, so this needs manual review." : ""}`}
					/>
				)}
				{isDuplicate && <EntityActivityCard entity="Payment" entityId={full.id} title="Classification record" description="Who marked this as a duplicate and when." />}
				<Can permission="payments:mark-duplicate">
					{canOfferMarkDuplicate(full) && (
						<Button variant="outline" className="w-full" onClick={() => setMarking(true)}>
							Mark as duplicate…
						</Button>
					)}
				</Can>
				<Can permission="payments:reverse">
					{full.status === "successful" && (
						<Button variant="outline" className="w-full text-destructive" onClick={() => setReversing(true)}>
							Reverse payment…
						</Button>
					)}
				</Can>
				{reversing && <ReversePaymentDialog payment={full} onClose={() => setReversing(false)} />}
				{marking && <MarkDuplicateDialog payment={full} onClose={() => setMarking(false)} />}
				{viewingOriginal && <PaymentDetailsDialog payment={viewingOriginal} onClose={() => setViewingOriginal(null)} />}
			</DialogContent>
		</Dialog>
	);
}

export function UpdateStatusDialog({ payment, onClose }: PaymentDialogProps) {
	const update = useUpdatePaymentStatus();
	const [status, setStatus] = useState<SettablePaymentStatus | "">("");
	const [reason, setReason] = useState("");
	const marksPaid = status === "successful";

	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Update payment status"
			description={`Reference ${payment.gatewayReference} is ${payment.status}. Only change it once you've verified what really happened.`}
			confirmLabel="Update status"
			confirmDisabled={!status}
			requireText={marksPaid ? "confirm" : undefined}
			onConfirm={async () => {
				if (!status) return false;
				const res = await update.mutateAsync({ id: payment.id, body: { status, reason: reason.trim() || undefined } });
				if (!res.success) {
					toast.error(res.message);
					return false;
				}
				toast.success("Payment updated");
			}}
		>
			<Select value={status} onValueChange={(value) => setStatus(value as SettablePaymentStatus)}>
				<SelectTrigger className="w-full" aria-label="New status">
					<SelectValue placeholder="Choose a status" />
				</SelectTrigger>
				<SelectContent>
					{SETTABLE_STATUS_OPTIONS.map((option) => (
						<SelectItem key={option.value} value={option.value}>
							{option.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>

			{marksPaid && (
				<Notice
					tone="warning"
					title="This activates the customer's plan"
					text="Do this only after you've confirmed the money in your Paystack dashboard or bank account."
				/>
			)}

			<Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)" aria-label="Reason" />
		</ConfirmDialog>
	);
}

type DuplicateField = "originalReference" | "reason" | "confirmAccidentalDuplicate" | "acknowledgeBusinessEffects";

function fieldErrors(res: ApiErrorResponse): Partial<Record<DuplicateField, string>> {
	if (res.code !== "VALIDATION_ERROR" || !Array.isArray(res.details)) return {};

	const errors: Partial<Record<DuplicateField, string>> = {};
	for (const detail of res.details as { field?: string; message?: string }[]) {
		const field = detail.field?.split(".").pop() as DuplicateField | undefined;
		if (field && detail.message && !errors[field]) errors[field] = detail.message;
	}
	return errors;
}

export function MarkDuplicateDialog({ payment, onClose }: PaymentDialogProps) {
	const mark = useMarkPaymentDuplicate();
	const [originalReference, setOriginalReference] = useState("");
	const [reason, setReason] = useState("");
	const [confirmed, setConfirmed] = useState(false);
	const [acknowledged, setAcknowledged] = useState(false);
	const debouncedReference = useDebouncedValue(originalReference.trim(), 400);
	const preview = useDuplicatePreview(payment.id, debouncedReference);
	const info = preview.data;
	const needsAcknowledgement = info ? info.requiresAcknowledgement : payment.businessProcessed === true;
	const [errors, setErrors] = useState<Partial<Record<DuplicateField, string>>>({});
	const [formError, setFormError] = useState<string | null>(null);

	const clear = () => {
		setErrors({});
		setFormError(null);
	};

	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Mark as duplicate record?"
			description={`${payment.gatewayReference} · ${formatCurrency(paymentTotal(payment))}. This record will be kept for audit but removed from the customer's payment history and from revenue.`}
			confirmLabel="Mark as duplicate"
			confirmDisabled={!originalReference.trim() || !reason.trim() || !confirmed || (needsAcknowledgement && !acknowledged)}
			onConfirm={async () => {
				clear();
				const res = await mark.mutateAsync({
					id: payment.id,
					body: { originalReference: originalReference.trim(), reason: reason.trim(), confirmAccidentalDuplicate: true, ...(needsAcknowledgement ? { acknowledgeBusinessEffects: true } : {}) },
				});

				if (res.success) {
					toast.success("Payment marked as duplicate", { description: `Linked to ${originalReference.trim()}.` });
					return;
				}

				if (isAmbiguousFailure(res)) return settleFailure(res, "Marking this payment as a duplicate");

				if (res.status === 403 || res.code === "FORBIDDEN") {
					setFormError("You don't have permission to mark payments as duplicates.");
					return false;
				}

				const fields = fieldErrors(res);
				if (Object.keys(fields).length) {
					setErrors(fields);
					return false;
				}

				setFormError(res.message);
				return false;
			}}
		>
			<div className="space-y-4">
				<Notice
					tone="warning"
					title="Only for accidental duplicate records"
					text="Use this when the same payment was recorded twice inside the system. It does not refund, reverse or change any wallet, subscription or router. If the customer was genuinely charged twice, do not use this."
				/>

				{needsAcknowledgement && (
					<Notice
						tone="warning"
						title="This payment has already been processed"
						text="It may have caused an additional subscription period or provisioning action. Marking it as a duplicate will not correct the customer's subscription or wallet. It will be flagged as reconciliation required so it can be reviewed separately."
					/>
				)}
				{info?.warnings
					.filter((warning) => warning.code !== "ALREADY_PROCESSED")
					.map((warning) => (
						<Notice key={warning.code} tone="warning" title={warning.code === "DATE_GAP" ? "Large gap between the two payments" : "Check before confirming"} text={warning.message} />
					))}
				{info?.dates && (
					<div className="rounded-lg border p-3 text-[13px]" aria-label="Payment dates">
						<p className="font-medium">Payment dates</p>
						<p className="text-muted-foreground">
							This record: {info.dates.candidatePaymentDate ? formatDateTime(info.dates.candidatePaymentDate) : "—"}
						</p>
						<p className="text-muted-foreground">
							Original: {info.dates.originalPaymentDate ? formatDateTime(info.dates.originalPaymentDate) : "—"}
						</p>
					</div>
				)}

				<div className="space-y-1.5">
					<Label htmlFor="original-reference" className="text-[13px] font-normal">
						Original successful payment reference
					</Label>
					<Input
						id="original-reference"
						autoComplete="off"
						value={originalReference}
						onChange={(e) => {
							setOriginalReference(e.target.value);
							clear();
						}}
						placeholder="e.g. WSN-…"
						aria-invalid={!!errors.originalReference}
					/>
					{errors.originalReference && <p role="alert" className="text-sm text-destructive">{errors.originalReference}</p>}
				</div>

				<div className="space-y-1.5">
					<Label htmlFor="duplicate-reason" className="text-[13px] font-normal">
						Reason
					</Label>
					<Textarea
						id="duplicate-reason"
						value={reason}
						onChange={(e) => {
							setReason(e.target.value);
							clear();
						}}
						maxLength={500}
						placeholder="For example: renewal recorded twice by mistake"
						aria-invalid={!!errors.reason}
					/>
					{errors.reason && <p role="alert" className="text-sm text-destructive">{errors.reason}</p>}
				</div>

				<div className="flex items-start gap-2.5">
					<Checkbox
						id="confirm-accidental-duplicate"
						checked={confirmed}
						onCheckedChange={(value) => {
							setConfirmed(value === true);
							clear();
						}}
						className="mt-0.5"
					/>
					<Label htmlFor="confirm-accidental-duplicate" className="text-[13px] font-normal leading-snug">
						I confirm this is an accidental duplicate internal record and not a genuine second charge to the customer.
					</Label>
				</div>
				{errors.confirmAccidentalDuplicate && <p role="alert" className="text-sm text-destructive">{errors.confirmAccidentalDuplicate}</p>}

				{needsAcknowledgement && (
					<div className="flex items-start gap-2.5">
						<Checkbox
							id="acknowledge-business-effects"
							checked={acknowledged}
							onCheckedChange={(value) => {
								setAcknowledged(value === true);
								clear();
							}}
							className="mt-0.5"
						/>
						<Label htmlFor="acknowledge-business-effects" className="text-[13px] font-normal leading-snug">
							I understand this does not reverse any extra subscription period, provisioning or wallet debit, and that reconciliation is still required.
						</Label>
					</div>
				)}

				{formError && (
					<p role="alert" className="text-sm text-destructive">
						{formError}
					</p>
				)}
			</div>
		</ConfirmDialog>
	);
}

export function ReversePaymentDialog({ payment, onClose }: PaymentDialogProps) {
	const reverse = useReversePayment();
	const [reason, setReason] = useState("");
	const [error, setError] = useState<string | null>(null);

	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			destructive
			requireText="reverse"
			title="Reverse this payment?"
			description={`Marks ${formatCurrency(paymentTotal(payment))} (${payment.gatewayReference}) as refunded, credits it to the customer's wallet and removes it from revenue.`}
			confirmLabel="Reverse payment"
			onConfirm={async () => {
				if (reason.trim().length < 3) {
					setError("Give a short reason, for example: duplicate renewal");
					return false;
				}

				const res = await reverse.mutateAsync({ id: payment.id, reason: reason.trim() });
				if (!res.success) return settleFailure(res, "The reversal");
				toast.success("Payment reversed", { description: "The amount was credited to the customer's wallet." });
			}}
		>
			<div className="space-y-3">
				<Notice
					tone="warning"
					title="The amount goes back to the customer's wallet"
					text="They can spend it on any plan or ask you to pay it out. Don't refund them separately, or they'll be refunded twice. If they should also lose the time they were given, correct it with Extend using negative days."
				/>
				<Textarea
					value={reason}
					onChange={(e) => {
						setReason(e.target.value);
						setError(null);
					}}
					placeholder="Reason"
					aria-label="Reason"
					aria-invalid={!!error}
				/>
				{error && (
					<p role="alert" className="text-sm text-destructive">
						{error}
					</p>
				)}
			</div>
		</ConfirmDialog>
	);
}
