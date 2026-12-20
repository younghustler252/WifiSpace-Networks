# Duplicate Payment Management — Implementation Specification

**Project:** WifiSpace Networks  
**Area:** Payment administration, payment history, reporting and audit  
**Document status:** Ready for implementation  
**Priority:** High — financial integrity  
**Target branch for implementation:** To be selected by the project maintainer

## 1. Objective

Introduce a safe, auditable way for authorized administrators to identify and manually classify an accidentally duplicated internal payment record.

The feature must distinguish an accidental duplicate record from a genuine second charge. It must preserve the original payment, prevent unintended wallet or subscription effects, and keep internal administrative statuses out of the customer-facing experience.

This is a specification only. Do not treat this document commit as implementation of the feature.

## 2. Critical business distinction

There are two different situations:

1. **Accidental duplicate record:** One real payment exists, but the same payment was entered or recorded twice in WifiSpace. The erroneous extra internal record may be marked `duplicate` and linked to the canonical/original payment.
2. **Genuine double charge:** The customer actually made two separate payments or was charged twice by a payment provider. Both transactions represent real financial events. Do not mark the second transaction as an accidental duplicate merely to hide it. It must remain recorded and be handled through the appropriate refund or reconciliation process.

The administrator must explicitly confirm that the record being classified is an accidental duplicate internal record, not a second genuine charge.

## 3. Internal payment statuses

Retain the existing statuses and add `duplicate`:

- `initiated`
- `pending`
- `successful`
- `failed`
- `expired`
- `refunded`
- `duplicate`

Update every relevant backend enum/schema, domain entity, persistence model, repository, mapper, validator, API type, frontend type, badge and admin filter that depends on payment status. Check all status comparisons and aggregations rather than only adding a UI label.

### Duplicate status semantics

- A duplicate record remains in the database and audit history.
- It must reference the canonical/original payment record.
- The original payment must not be modified by this operation.
- Store the original payment ID/reference, reason, actor/admin ID, timestamp and previous status.
- Do not delete the duplicate record.
- Do not refund, reverse, debit or credit a wallet, or change a subscription as a side effect.
- Duplicate records must not count as successful revenue or successful payment totals.
- Preserve the record's original amount, gateway reference and transaction metadata for investigation.

## 4. Admin capability

Add a **Mark as Duplicate** action to the appropriate admin payment detail interface.

### Authorization

- Introduce a granular permission named `payments:mark-duplicate`.
- Initially grant it only to the superadmin role, unless the existing server-side authorization architecture requires a more restrictive equivalent.
- Enforce authorization on the backend endpoint/use case. Hiding the button in the frontend is not authorization.
- Align frontend visibility with the server permission model.
- Do not broaden unrelated staff permissions as part of this task.

### Confirmation dialog

The action must require:

1. The original/canonical payment reference.
2. A non-empty reason explaining why this record is an accidental duplicate.
3. An explicit confirmation that this is an accidental duplicate record and not a genuine second charge.

Show the selected payment and the proposed original payment clearly before submission. Make the action deliberate; avoid one-click status changes.

### Validation and safety rules

- The original payment reference must resolve to an existing payment.
- A payment cannot reference itself.
- Prevent invalid or circular duplicate relationships.
- The original and duplicate must satisfy appropriate ownership/customer and transaction consistency checks. If the records do not belong together or cannot be confidently reconciled, reject the operation and require investigation.
- Do not silently overwrite an existing duplicate relationship.
- Reject repeated attempts or handle them idempotently with a clear response.
- Use an atomic/concurrency-safe operation so two administrators cannot race to create conflicting relationships.
- Record the previous status before changing it to `duplicate`.
- Do not allow a record already marked duplicate to be reclassified through the same action.
- **First-release safety rule:** if the candidate record has already been business-processed (for example, `businessProcessed: true` or equivalent), block this action. Do not change its status while leaving an applied subscription, provisioning or other business effect in place. Such cases require a separately designed reconciliation workflow.

The operation must not mutate the canonical/original payment.

## 5. Admin payment filtering and visibility

Add `Duplicate` to the admin payment status filter. Admins with the appropriate payment access must be able to find and inspect duplicate records.

The admin filter should support the existing statuses:

- All payments
- Initiated
- Pending
- Successful
- Failed
- Expired
- Refunded
- Duplicate

Ensure server-side filtering supports `duplicate`; do not implement this as a frontend-only filter over a partial page of results.

Duplicate payment detail should show:
- Duplicate status
- Canonical/original payment reference and link to its detail
- Reason for classification
- Previous status
- Admin who performed the action
- Date/time of classification
- Relevant audit history

Where appropriate, the original payment detail should also show that a duplicate record has been linked to it. This is an informational relationship only; do not alter the original payment status.

## 6. Customer-facing payment statuses

Keep the full internal status model, but present a smaller, understandable set of statuses to customers.

| Internal status | Customer-facing presentation |
| --- | --- |
| `initiated` | Pending |
| `pending` | Pending |
| `successful` | Successful |
| `failed` | Failed |
| `expired` | Failed |
| `refunded` | Refunded |
| `duplicate` | Not shown in normal customer payment history |

Requirements:

- Do not expose the duplicate filter or duplicate status to customers.
- Exclude duplicate records from normal customer payment history, customer payment summaries and customer-facing payment lists.
- Enforce this in backend customer queries/authorization, not only by hiding frontend controls.
- A customer must not be able to retrieve a duplicate record by guessing or manipulating a payment ID or API request.
- Keep the original successful payment visible in the customer's history.
- Map statuses for presentation; do not rewrite the underlying internal status just to simplify the customer UI.
- Preserve existing payment references, amounts, dates and transaction details for legitimate customer-visible payments.
- Use clear, consistent labels and badges for Pending, Successful, Failed and Refunded.

A genuine second charge is not an accidental duplicate record. Do not hide a real second transaction from the customer. It must remain visible according to its actual status until it is genuinely refunded or otherwise resolved.

## 7. Payment processing and reporting safeguards

Review payment processing paths, including gateway callbacks/webhooks, manual payment recording, status updates and successful-payment processing.

- A duplicate record must never trigger successful-payment processing.
- Changing a record to duplicate must not invoke wallet, subscription, provisioning, reversal or refund operations.
- Ensure duplicate records are excluded from successful revenue totals, successful payment counts and any other financial aggregates that should represent actual successful payments.
- Do not accidentally exclude the canonical/original successful payment.
- Preserve the existing idempotency and `businessProcessed` protections.
- Review reports, exports, dashboard metrics and admin summary cards for status assumptions.
- Do not assume that changing a status automatically undoes previously applied business effects.

## 8. Audit requirements

Use the existing audit infrastructure where possible. Record at minimum:

- Actor/admin ID
- Action name (for example, `payment.mark_duplicate`)
- Duplicate payment ID and reference
- Canonical/original payment ID and reference
- Previous status and new status
- Reason supplied by the administrator
- Timestamp
- Request IP and other standard audit metadata available in the existing system

Audit records must be immutable through the normal payment UI. The action should be traceable from the payment detail/audit history.

## 9. Implementation phases and required checkpoints

Implement this as one feature in three sequential phases. The phases may be completed in one development session, but do not proceed past a phase with failing checks or unresolved safety issues.

### Phase 1 — Backend, persistence and authorization

- Inspect the current payment architecture and identify all status definitions and status-dependent logic.
- Add the internal `duplicate` status throughout the backend and persistence layer.
- Add and validate duplicate relationship and audit metadata.
- Implement the authorized, atomic mark-as-duplicate use case and API endpoint.
- Add the granular server-side permission.
- Implement safe admin filtering and customer-side exclusion/status presentation at the API/query layer.
- Update revenue and payment aggregations.
- Preserve existing gateway and payment processing behavior.

**Checkpoint:** Backend tests pass; unauthorized requests are rejected; duplicate classification cannot mutate wallet/subscription state; processed records are blocked; canonical payment remains unchanged.

### Phase 2 — Admin and customer interfaces

- Add the admin status filter including Duplicate.
- Add the Mark as Duplicate action and required confirmation dialog.
- Display the duplicate relationship, reason and audit information in admin details.
- Show a link to the canonical payment and, where appropriate, a reciprocal informational link.
- Keep duplicate status/filter absent from customer UI.
- Present only the simplified customer-facing statuses.

**Checkpoint:** Admins with permission can find and classify eligible records; customers cannot see or retrieve duplicate records; normal customer payment flows remain intact.

### Phase 3 — Regression testing and verification

Run relevant unit, integration and frontend tests. Add coverage for at least:

- Valid accidental duplicate classification.
- Missing/invalid original reference.
- Self-reference.
- Circular or otherwise invalid relationship.
- Missing reason.
- Missing explicit confirmation.
- Unauthorized admin.
- Record already marked duplicate.
- Already business-processed record.
- Repeated/concurrent classification attempts.
- Canonical/original payment remains unchanged.
- No wallet credit/debit, refund, reversal or subscription mutation.
- Duplicate exclusion from successful revenue and counts.
- Admin duplicate filtering and detail visibility.
- Customer history and summaries exclude duplicate records.
- Customer API cannot retrieve duplicate records directly.
- Customer-facing mapping for all internal statuses.
- Genuine second charge remains a normal visible payment record.
- Existing payment gateway, webhook, manual payment and successful-processing regression tests.

**Checkpoint:** Report test commands and actual results. Do not claim checks passed unless they were run. Identify any tests that could not be run and why.

## 10. Out of scope

Do not include the following in this feature:

- Automatic duplicate detection or automatic classification.
- Automatic refunds or payment reversals.
- Wallet debit/credit or balance reconciliation.
- Subscription/provisioning rollback.
- Deleting payment records.
- Hiding genuine second charges.
- A general rewrite of payment processing.
- Broad staff-role or permission restructuring.
- Unrelated UI or architecture refactoring.

If an already-processed payment needs correction, document the case and propose a separate reconciliation design rather than bypassing the first-release safety rule.

## 11. Developer workflow and delivery expectations

Before coding:
1. Inspect the current implementation on the target branch; do not rely solely on this specification or assumptions about old code.
2. Trace all status definitions, status transitions, successful-payment processing, manual payment creation, gateway callbacks, reporting aggregates, audit services and server/frontend permission checks.
3. Identify any mismatch between existing frontend behavior and backend routes/use cases.
4. Present a concise implementation plan and any discovered architectural risks.

During implementation:
- Follow the existing project conventions and reuse existing services where appropriate.
- Keep changes scoped to this feature.
- Do not weaken authorization or financial safeguards to make tests pass.
- Do not silently change unrelated API contracts.

At completion, report:
- Files/modules changed.
- API and permission changes.
- Customer/admin behavior changes.
- Tests run and their actual results.
- Any migration or deployment considerations.
- Known limitations and any cases intentionally blocked for manual reconciliation.

Do not merge or deploy without the project maintainer's approval.
