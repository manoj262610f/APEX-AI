# APEX_AI Firestore Security Specification

## 1. Data Invariants
1. **Default Deny**: Every unmatched path is denied (`allow read, write: if false`).
2. **Identity Integrity**: Every document created by an authenticated user must have `ownerId == request.auth.uid` (or `uid == request.auth.uid` for `/users/{userId}`), with `request.auth.token.email_verified == true`.
3. **No Privilege Escalation**: Users cannot create or mutate `role: 'admin'` on `/users/{userId}`, nor write to `/admins/{userId}`.
4. **Demo Mode Lock**: `/settings/{userId}` and `/orders/{orderId}` strictly enforce `tradingMode == 'DEMO'`.
5. **Relational Integrity**: `/backtest_trades/{tradeId}` must reference an existing `/backtest_runs/{runId}` owned by the same operator.
6. **Temporal Integrity**: `createdAt` / `updatedAt` timestamps on Firestore client mutations must equal `request.time` and `createdAt` is immutable on updates.
7. **Immutable Audit Logs**: `risk_events`, `system_events`, and `execution_logs` cannot be updated or deleted by clients after creation.
8. **Terminal Order Locking**: Once a `DemoOrder` reaches `filled`, `cancelled`, or `rejected`, non-admin clients cannot update it.

## 2. Dirty Dozen Adversarial Payloads
1. Unauthenticated read/write to `/users/user1`.
2. Shadow field injection (`{ ...validSettings, isAdmin: true }`) on `/settings/user1`.
3. Spoofed `ownerId` (`ownerId: "victim_uid"`) on `/orders/order1`.
4. Unverified email token (`email_verified: false`) writing to `/strategies/strat1`.
5. Live mode bypass (`tradingMode: "LIVE"`) in `/settings/user1` or `/orders/order1`.
6. Malformed document ID (`"../../etc/passwd"` or 200-char string) failing `isValidId()`.
7. Cross-user query (`list` on `/orders` without `where('ownerId', '==', uid)`).
8. Mutating immutable `createdAt` or `ownerId` on `/orders/order1` update.
9. Updating a terminal `DemoOrder` (`status: 'filled'` -> `'open'`).
10. Writing an orphaned `/backtest_trades/t1` whose `runId` does not exist in `/backtest_runs`.
11. Mutating an immutable `/risk_events/evt1` record.
12. Over-sized string payload (>500 chars in `reason` or >24 chars in `symbol`) to exhaust Firestore resources.
