// StoreKit 2 bridge for the Keel iOS shell (StoreKit P5 / phase A1).
//
// The Rust shell (`src-tauri/src/purchases.rs`) calls these `@_cdecl`
// functions through `extern "C"`. Every function copies its C string inputs
// synchronously before returning and delivers exactly one JSON envelope
// through the callback:
//
//   {"ok":true,"data":...}
//   {"ok":false,"error":{"code":"..."}}
//
// The callback context is owned by Rust and handed back untouched; Swift
// never dereferences it. No token, transaction id or other purchase detail is
// logged or persisted here. The app account token arrives as a transient Swift
// String copy (Rust holds it in `Zeroizing<String>`) and is never logged,
// stored or reused. `Product` price and period are the only source of
// pricing/period data; nothing is hardcoded in the UI path.
//
// Transaction finish policy: verified transactions from `purchase()`, restore
// current entitlements and pending `Transaction.updates` are returned
// unfinished. Rust records the server outcome (success, permanent rejection,
// or a durable `pending-membership.json` staging) and then calls
// `keel_storekit_finish`; only that call finishes the StoreKit transaction. If
// the app is killed before that, StoreKit redelivers the unfinished
// transaction (`Transaction.unfinished` / `Transaction.updates`).

import Foundation
import StoreKit
import UIKit

typealias RawCallback = @convention(c) (
    UnsafePointer<CChar>?, UnsafeMutableRawPointer?
) -> Void

private struct BridgeProduct: Encodable {
    let id: String
    let displayPrice: String
    let displayName: String
    let periodUnit: String
}

private struct BridgeRenewalInfo: Encodable {
    let currentProductId: String
    let autoRenewPreference: String?
    let willAutoRenew: Bool
}

private struct BridgePurchaseResult: Encodable {
    let result: String
    let transactionId: String?
    let originalTransactionId: String?
    let productId: String?
    let isUpgraded: Bool?
    let expirationDate: Int64?
    let renewalInfo: BridgeRenewalInfo?

    init(
        result: String,
        transactionId: String?,
        originalTransactionId: String?,
        productId: String? = nil,
        isUpgraded: Bool? = nil,
        expirationDate: Int64? = nil,
        renewalInfo: BridgeRenewalInfo? = nil
    ) {
        self.result = result
        self.transactionId = transactionId
        self.originalTransactionId = originalTransactionId
        self.productId = productId
        self.isUpgraded = isUpgraded
        self.expirationDate = expirationDate
        self.renewalInfo = renewalInfo
    }
}

private struct BridgeRestoreResult: Encodable {
    let transactionIds: [String]
    let originalTransactionIds: [String]
    let cancelled: Bool?

    init(
        transactionIds: [String],
        originalTransactionIds: [String],
        cancelled: Bool? = nil
    ) {
        self.transactionIds = transactionIds
        self.originalTransactionIds = originalTransactionIds
        self.cancelled = cancelled
    }
}

private struct BridgePendingTransaction: Encodable {
    let transactionId: String
    let originalTransactionId: String
}

private struct BridgeFinishResult: Encodable {
    let finished: Bool
}

private struct BridgeSubscriptionAuditChain: Encodable {
    let originalTransactionId: String
    let productId: String
    let state: String
    let expiresAtMs: Int64?
    let revokedAtMs: Int64?
}

private struct BridgeSubscriptionAuditResult: Encodable {
    let chains: [BridgeSubscriptionAuditChain]
}

private struct BridgeDiscardQueuedResult: Encodable {
    let discarded: Int
}

private struct BridgeManageResult: Encodable {}

private struct ErrorPayload: Encodable {
    let code: String
}

private struct SuccessEnvelope<T: Encodable>: Encodable {
    let ok: Bool
    let data: T
}

private struct FailureEnvelope: Encodable {
    let ok: Bool
    let error: ErrorPayload
}

private func encodeJSON<T: Encodable>(_ value: T) -> String? {
    let encoder = JSONEncoder()
    guard let data = try? encoder.encode(value),
          let text = String(data: data, encoding: .utf8) else {
        return nil
    }
    return text
}

/// Redacted StoreKit diagnostics: stage names, enums, booleans, counts and
/// elapsed milliseconds only — never transaction ids, receipts, tokens or raw
/// error descriptions.
private func iapLog(_ message: String) {
    NSLog("%@", "keel-ios: iap \(message)")
}

private func iapElapsedMs(since start: Date) -> Int {
    max(0, Int(Date().timeIntervalSince(start) * 1000))
}

private func iapPlanLabel(_ productId: String) -> String {
    switch productId {
    case "keel.membership.quarterly":
        return "quarterly"
    case "keel.membership.annual":
        return "annual"
    default:
        return "unknown"
    }
}

@available(iOS 16.0, *)
private func iapEnvironmentLabel(_ environment: AppStore.Environment) -> String {
    switch environment {
    case .xcode:
        return "Xcode"
    case .sandbox:
        return "Sandbox"
    case .production:
        return "Production"
    default:
        return "Unknown"
    }
}

private func iapVerificationErrorLabel(
    _ error: VerificationResult<Transaction>.VerificationError
) -> String {
    switch error {
    case .revokedCertificate:
        return "revoked_certificate"
    case .invalidCertificateChain:
        return "invalid_certificate_chain"
    case .invalidDeviceVerification:
        return "invalid_device_verification"
    case .invalidEncoding:
        return "invalid_encoding"
    case .invalidSignature:
        return "invalid_signature"
    case .missingRequiredProperties:
        return "missing_required_properties"
    @unknown default:
        return "unknown"
    }
}

/// Copies `json` into a temporary C string, invokes the Rust callback, and
/// frees the copy after the callback returns (Rust copies the payload before
/// returning). `nil` signals a bridge encoding failure to Rust.
private func emit(_ callback: RawCallback, _ context: UnsafeMutableRawPointer?, _ json: String?) {
    guard let json = json, let cString = strdup(json) else {
        callback(nil, context)
        return
    }
    callback(UnsafePointer(cString), context)
    free(cString)
}

private func sendSuccess<T: Encodable>(
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?,
    _ data: T
) {
    let envelope = SuccessEnvelope(ok: true, data: data)
    emit(callback, context, encodeJSON(envelope))
}

private func sendFailure(
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?,
    code: String
) {
    let envelope = FailureEnvelope(ok: false, error: ErrorPayload(code: code))
    emit(callback, context, encodeJSON(envelope))
}

/// Map StoreKit's subscription period onto the shared contract literal.
/// Only the two configured plans are exposed; anything else is filtered out
/// by the products query so the UI never shows an unrecognized plan.
private func mapPeriodUnit(_ period: Product.SubscriptionPeriod) -> String? {
    switch (period.unit, period.value) {
    case (.month, 3):
        return "quarter"
    case (.year, 1):
        return "year"
    default:
        return nil
    }
}

/// Rust callback invoked when a new verified transaction is buffered, so the
/// WebView can drain and submit it without waiting for a foreground cycle.
typealias UpdateNotifyCallback = @convention(c) () -> Void

private final class UpdateNotifier {
    static let shared = UpdateNotifier()
    private let lock = NSLock()
    private var callback: UpdateNotifyCallback?

    func set(_ callback: @escaping UpdateNotifyCallback) {
        lock.lock()
        self.callback = callback
        lock.unlock()
    }

    func notify() {
        lock.lock()
        let callback = self.callback
        lock.unlock()
        callback?()
    }
}

/// Verified transactions observed through `Transaction.updates` or seeded
/// from `Transaction.unfinished` while the app is running (for example an Ask
/// to Buy purchase approved after `purchase()` returned `pending`). Held
/// unfinished until drained by `keel_storekit_pending`; `keel_storekit_pending`
/// also re-reads `Transaction.unfinished`, so StoreKit redelivers them after a
/// relaunch if the app is killed before its server outcome is recorded.
/// Delivered ids are remembered so a concurrent seed/update cannot enqueue the
/// same transaction again after a drain returned it.
private final class PendingTransactionStore {
    static let shared = PendingTransactionStore()

    private let lock = NSLock()
    private var transactions: [Transaction] = []
    private var queued: Set<String> = []
    private var delivered: Set<String> = []
    private var deliveredOrder: [String] = []
    private let cap = 100
    private let deliveredCap = 256

    func add(_ transaction: Transaction) {
        let id = String(transaction.id)
        var added = false
        lock.lock()
        if !queued.contains(id) && !delivered.contains(id) && transactions.count < cap {
            queued.insert(id)
            transactions.append(transaction)
            added = true
        }
        lock.unlock()
        if added {
            UpdateNotifier.shared.notify()
        }
    }

    func drain() -> [Transaction] {
        lock.lock()
        defer { lock.unlock() }
        let items = transactions
        transactions.removeAll()
        queued.removeAll()
        return items
    }

    /// Records ids returned to Rust and drops any copy a concurrent listener
    /// added between `drain()` and the unfinished scan. Unfinished transactions
    /// are still re-read from StoreKit on each drain until finish succeeds.
    func markDelivered(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        lock.lock()
        markDeliveredLocked(ids)
        lock.unlock()
    }

    /// Drops queued copies for exact transaction ids or a fallback original id
    /// and remembers the dropped ids as delivered so a concurrent listener
    /// cannot re-enqueue them. Returns how many transaction ids were touched.
    func discard(transactionIds: Set<String>, originalIds: Set<String>) -> Int {
        var ids = transactionIds
        lock.lock()
        if !originalIds.isEmpty {
            for transaction in transactions {
                let id = String(transaction.id)
                if originalIds.contains(String(transaction.originalID)) {
                    ids.insert(id)
                }
            }
        }
        if !ids.isEmpty {
            transactions.removeAll { ids.contains(String($0.id)) }
            for id in ids {
                queued.remove(id)
            }
            markDeliveredLocked(ids)
        }
        lock.unlock()
        return ids.count
    }

    private func markDeliveredLocked(_ ids: Set<String>) {
        for id in ids {
            if delivered.insert(id).inserted {
                deliveredOrder.append(id)
                if deliveredOrder.count > deliveredCap {
                    let evicted = deliveredOrder.removeFirst()
                    delivered.remove(evicted)
                }
            }
            if queued.remove(id) != nil {
                transactions.removeAll { String($0.id) == id }
            }
        }
    }
}

/// Starts the `Transaction.updates` listener at most once per process.
private final class ListenerState {
    static let shared = ListenerState()

    private let lock = NSLock()
    private var started = false

    func ensureStarted() {
        lock.lock()
        if started {
            lock.unlock()
            return
        }
        started = true
        lock.unlock()

        // Subscribe to updates first so a transaction arriving during startup
        // is not missed between the unfinished seed and the updates loop.
        Task.detached(priority: .background) {
            for await update in Transaction.updates {
                switch update {
                case .verified(let transaction):
                    PendingTransactionStore.shared.add(transaction)
                    iapLog("stage=sk_updates_seen count=1")
                case .unverified(_, let error):
                    // Failure closed: an unverified update never stows a
                    // transaction for submission.
                    iapLog("stage=sk_updates_unverified reason=\(iapVerificationErrorLabel(error))")
                }
            }
        }
        Task.detached(priority: .background) {
            // Seed any transaction left unfinished by an earlier process;
            // pending drains also re-read Transaction.unfinished for retry.
            var seen = 0
            for await result in Transaction.unfinished {
                if case .verified(let transaction) = result {
                    PendingTransactionStore.shared.add(transaction)
                    seen += 1
                }
            }
            iapLog("stage=sk_unfinished_seen count=\(seen)")
        }
    }
}

private func ensureUpdatesListener() {
    ListenerState.shared.ensureStarted()
}

/// Starts the StoreKit updates listener. Called from the shell setup so
/// transactions approved while the app was closed are observed promptly.
@_cdecl("keel_storekit_ensure_listener")
func keelStoreKitEnsureListener() {
    ensureUpdatesListener()
}

/// Registers the Rust pending-update callback before the listener starts.
@_cdecl("keel_storekit_set_update_callback")
func keelStoreKitSetUpdateCallback(_ callback: @escaping UpdateNotifyCallback) {
    UpdateNotifier.shared.set(callback)
}

/// Queries StoreKit for the configured subscription product ids (comma
/// separated, already validated by Rust). `displayPrice`, `displayName` and
/// the period all come from `Product`.
@_cdecl("keel_storekit_products")
func keelStoreKitProducts(
    _ productIds: UnsafePointer<CChar>?,
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?
) {
    let joined = productIds.map { String(cString: $0) } ?? ""
    let ids = joined.split(separator: ",", omittingEmptySubsequences: true).map(String.init)
    ensureUpdatesListener()
    guard !ids.isEmpty else {
        sendFailure(callback, context, code: "invalid_product")
        return
    }

    Task {
        do {
            let fetched = try await Product.products(for: ids)
            let mapped = fetched.compactMap { product -> BridgeProduct? in
                guard product.type == .autoRenewable,
                      product.subscription != nil,
                      let period = product.subscription?.subscriptionPeriod,
                      let periodUnit = mapPeriodUnit(period) else {
                    return nil
                }
                return BridgeProduct(
                    id: product.id,
                    displayPrice: product.displayPrice,
                    displayName: product.displayName,
                    periodUnit: periodUnit
                )
            }
            sendSuccess(callback, context, mapped)
        } catch {
            sendFailure(callback, context, code: "products_failed")
        }
    }
}

private struct SubscriptionAuditBridgeError: Error {
    let code: String
}

private func iapMillis(_ date: Date?) -> Int64? {
    date.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) }
}

private func iapRenewalStateLabel(
    _ state: Product.SubscriptionInfo.RenewalState
) -> String {
    switch state {
    case .subscribed:
        return "active"
    case .inGracePeriod:
        return "grace"
    case .inBillingRetryPeriod:
        return "billing_retry"
    case .expired:
        return "expired"
    case .revoked:
        return "revoked"
    default:
        return "unknown"
    }
}

// BEGIN pure audit aggregation
struct IapAuditTransaction: Equatable {
    let id: String
    let originalId: String
    let productId: String
    let purchaseDate: Date
    let expirationDate: Date?
    let revocationDate: Date?
    let isUpgraded: Bool
}

struct IapAuditStatus: Equatable {
    let transactionId: String
    let state: String
}

func iapAuditStateRank(_ state: String) -> Int {
    switch state {
    case "revoked":
        return 0
    case "active":
        return 1
    case "grace":
        return 2
    case "billing_retry":
        return 3
    case "expired":
        return 4
    default:
        return 5
    }
}

private func iapCompareAuditIds(_ left: String, _ right: String) -> Int {
    if let leftId = UInt64(left), let rightId = UInt64(right) {
        if leftId == rightId { return 0 }
        return leftId > rightId ? 1 : -1
    }
    if left == right { return 0 }
    return left > right ? 1 : -1
}

func iapIsNewerAuditTransaction(
    _ left: IapAuditTransaction,
    _ right: IapAuditTransaction
) -> Bool {
    if left.purchaseDate != right.purchaseDate {
        return left.purchaseDate > right.purchaseDate
    }
    let leftExpiration = left.expirationDate ?? Date.distantPast
    let rightExpiration = right.expirationDate ?? Date.distantPast
    if leftExpiration != rightExpiration {
        return leftExpiration > rightExpiration
    }
    return iapCompareAuditIds(left.id, right.id) > 0
}

func iapNewestAuditTransaction(
    _ transactions: [IapAuditTransaction]
) -> IapAuditTransaction? {
    transactions.reduce(nil) { best, candidate in
        guard let best else { return candidate }
        return iapIsNewerAuditTransaction(candidate, best) ? candidate : best
    }
}

/// Selects the latest effective transaction in one originalID chain. Purchase
/// date is the primary order; revoked transactions older than a newer
/// non-revoked purchase are excluded; an `isUpgraded` old transaction never
/// overrides a non-upgraded transaction.
func iapSelectLatestAuditTransaction(
    _ transactions: [IapAuditTransaction]
) -> IapAuditTransaction? {
    var unique: [String: IapAuditTransaction] = [:]
    for transaction in transactions where unique[transaction.id] == nil {
        unique[transaction.id] = transaction
    }
    let candidates = Array(unique.values)
    guard !candidates.isEmpty else { return nil }

    let newestNonRevoked = iapNewestAuditTransaction(
        candidates.filter { $0.revocationDate == nil }
    )
    var eligible = candidates
    if let newestNonRevoked {
        eligible = candidates.filter { candidate in
            candidate.revocationDate == nil
                || candidate.purchaseDate >= newestNonRevoked.purchaseDate
        }
    }
    guard let newest = iapNewestAuditTransaction(eligible) else {
        return nil
    }
    guard newest.isUpgraded else { return newest }
    let nonUpgraded = eligible.filter { !$0.isUpgraded }
    return iapNewestAuditTransaction(nonUpgraded) ?? newest
}

func iapStatusStates(
    for latest: IapAuditTransaction,
    from statuses: [IapAuditStatus]
) -> [String] {
    statuses
        .filter { $0.transactionId == latest.id }
        .map(\.state)
}

func iapResolveAuditState(
    latest: IapAuditTransaction,
    statuses: [IapAuditStatus],
    now: Date
) -> String? {
    let statusStates = iapStatusStates(for: latest, from: statuses)
    var possibleStates: [String] = []
    if latest.revocationDate != nil {
        possibleStates.append("revoked")
    }
    if let expirationDate = latest.expirationDate {
        possibleStates.append(expirationDate > now ? "active" : "expired")
    }
    possibleStates.append(contentsOf: statusStates)
    if statusStates.isEmpty && possibleStates.isEmpty {
        return nil
    }
    return possibleStates.min {
        iapAuditStateRank($0) < iapAuditStateRank($1)
    } ?? "unknown"
}
// END pure audit aggregation

private func iapAuditTransaction(from transaction: Transaction) -> IapAuditTransaction {
    IapAuditTransaction(
        id: String(transaction.id),
        originalId: String(transaction.originalID),
        productId: transaction.productID,
        purchaseDate: transaction.purchaseDate,
        expirationDate: transaction.expirationDate,
        revocationDate: transaction.revocationDate,
        isUpgraded: transaction.isUpgraded
    )
}

/// Read-only local StoreKit audit. Never finishes transactions and never calls
/// `AppStore.sync()` unless the caller explicitly requested a user recheck.
private func iapRunSubscriptionAudit(
    productIds: [String],
    sync: Bool
) async throws -> BridgeSubscriptionAuditResult {
    let allowedProductIds = Set(productIds)
    guard !allowedProductIds.isEmpty else {
        throw SubscriptionAuditBridgeError(code: "invalid_product")
    }

    if sync {
        do {
            try await AppStore.sync()
        } catch {
            if isRestoreCancellation(error) {
                throw SubscriptionAuditBridgeError(code: "audit_cancelled")
            }
            throw SubscriptionAuditBridgeError(code: "audit_failed")
        }
    }

    let products: [Product]
    do {
        products = try await Product.products(for: productIds)
    } catch {
        throw SubscriptionAuditBridgeError(code: "products_failed")
    }
    let groupIds = Set(products.compactMap { $0.subscription?.subscriptionGroupID })
    guard !groupIds.isEmpty else {
        throw SubscriptionAuditBridgeError(code: "audit_failed")
    }

    var statuses: [Product.SubscriptionInfo.Status] = []
    for groupId in groupIds.sorted() {
        do {
            let groupStatuses = try await Product.SubscriptionInfo.status(for: groupId)
            statuses.append(contentsOf: groupStatuses)
        } catch {
            throw SubscriptionAuditBridgeError(code: "audit_failed")
        }
    }

    var candidatesByOriginalId: [String: [IapAuditTransaction]] = [:]
    var auditStatuses: [IapAuditStatus] = []

    for status in statuses {
        let transaction: Transaction
        switch status.transaction {
        case .verified(let verified):
            transaction = verified
        case .unverified:
            throw SubscriptionAuditBridgeError(code: "verification_failed")
        }
        if case .unverified = status.renewalInfo {
            throw SubscriptionAuditBridgeError(code: "verification_failed")
        }
        guard allowedProductIds.contains(transaction.productID),
              transaction.ownershipType == .purchased else {
            continue
        }
        let mapped = iapAuditTransaction(from: transaction)
        candidatesByOriginalId[mapped.originalId, default: []].append(mapped)
        auditStatuses.append(
            IapAuditStatus(
                transactionId: mapped.id,
                state: iapRenewalStateLabel(status.state)
            )
        )
    }

    for await result in Transaction.all {
        switch result {
        case .unverified:
            throw SubscriptionAuditBridgeError(code: "verification_failed")
        case .verified(let transaction):
            guard allowedProductIds.contains(transaction.productID),
                  transaction.ownershipType == .purchased else {
                continue
            }
            let mapped = iapAuditTransaction(from: transaction)
            candidatesByOriginalId[mapped.originalId, default: []].append(mapped)
        }
    }

    let originalIds = candidatesByOriginalId.keys.sorted()
    guard originalIds.count <= 4 else {
        throw SubscriptionAuditBridgeError(code: "audit_failed")
    }

    let now = Date()
    var chains: [BridgeSubscriptionAuditChain] = []
    for originalId in originalIds {
        let candidates = candidatesByOriginalId[originalId] ?? []
        guard let latest = iapSelectLatestAuditTransaction(candidates) else {
            continue
        }
        guard let state = iapResolveAuditState(
            latest: latest,
            statuses: auditStatuses,
            now: now
        ) else {
            throw SubscriptionAuditBridgeError(code: "audit_failed")
        }
        chains.append(
            BridgeSubscriptionAuditChain(
                originalTransactionId: originalId,
                productId: latest.productId,
                state: state,
                expiresAtMs: iapMillis(latest.expirationDate),
                revokedAtMs: iapMillis(latest.revocationDate)
            )
        )
    }
    return BridgeSubscriptionAuditResult(chains: chains)
}

/// Local-only read-only subscription audit. `productIds` is a comma-separated
/// list already validated by Rust; `syncRaw != 0` requests `AppStore.sync()`
/// only for an explicit user recheck.
@_cdecl("keel_storekit_subscription_audit")
func keelStoreKitSubscriptionAudit(
    _ productIdsPointer: UnsafePointer<CChar>?,
    _ syncRaw: Int32,
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?
) {
    let joined = productIdsPointer.map { String(cString: $0) } ?? ""
    let ids = joined.split(separator: ",", omittingEmptySubsequences: false).map {
        String($0).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    let sync = syncRaw != 0
    iapLog("stage=sk_audit_start sync=\(sync)")
    guard !ids.isEmpty, ids.allSatisfy({ !$0.isEmpty }) else {
        iapLog("stage=sk_audit_failed reason=invalid_product")
        sendFailure(callback, context, code: "invalid_product")
        return
    }
    guard Set(ids).count == ids.count else {
        iapLog("stage=sk_audit_failed reason=duplicate_product")
        sendFailure(callback, context, code: "invalid_product")
        return
    }

    Task {
        do {
            let payload = try await iapRunSubscriptionAudit(
                productIds: ids,
                sync: sync
            )
            iapLog("stage=sk_audit_result chains=\(payload.chains.count)")
            sendSuccess(callback, context, payload)
        } catch let error as SubscriptionAuditBridgeError {
            iapLog("stage=sk_audit_failed reason=\(error.code)")
            sendFailure(callback, context, code: error.code)
        } catch {
            iapLog("stage=sk_audit_failed reason=audit_failed")
            sendFailure(callback, context, code: "audit_failed")
        }
    }
}

/// Best-effort read of the verified renewal preference for the purchased
/// subscription. Failures or unmatched statuses return nil; callers must not
/// fabricate renewal state from the purchase transaction alone.
private func iapFetchRenewalInfo(
    subscriptionGroupID: String,
    originalTransactionID: UInt64
) async -> BridgeRenewalInfo? {
    do {
        let statuses = try await Product.SubscriptionInfo.status(
            for: subscriptionGroupID
        )
        for status in statuses {
            guard case .verified(let renewalInfo) = status.renewalInfo,
                  renewalInfo.originalTransactionID == originalTransactionID else {
                continue
            }
            iapLog("stage=sk_renewal_info matched=true")
            return BridgeRenewalInfo(
                currentProductId: renewalInfo.currentProductID,
                autoRenewPreference: renewalInfo.autoRenewPreference,
                willAutoRenew: renewalInfo.willAutoRenew
            )
        }
        iapLog("stage=sk_renewal_info matched=false")
    } catch {
        iapLog("stage=sk_renewal_info result=unavailable")
    }
    return nil
}

/// Purchases one configured product with the server-issued app account token.
/// Handles verified (returns ids, left unfinished for `keel_storekit_finish`),
/// unverified (failure, never success), user cancelled and pending (Ask to
/// Buy).
@_cdecl("keel_storekit_purchase")
func keelStoreKitPurchase(
    _ productIdPointer: UnsafePointer<CChar>?,
    _ tokenPointer: UnsafePointer<CChar>?,
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?
) {
    let productId = productIdPointer.map { String(cString: $0) } ?? ""
    let token = tokenPointer.map { String(cString: $0) } ?? ""
    ensureUpdatesListener()
    let started = Date()
    iapLog("stage=sk_purchase_start plan=\(iapPlanLabel(productId))")

    guard !productId.isEmpty else {
        iapLog("stage=sk_purchase_result result=failed elapsed_ms=\(iapElapsedMs(since: started))")
        sendFailure(callback, context, code: "invalid_product")
        return
    }
    guard let uuid = UUID(uuidString: token) else {
        iapLog("stage=sk_purchase_result result=failed elapsed_ms=\(iapElapsedMs(since: started))")
        sendFailure(callback, context, code: "invalid_token")
        return
    }

    Task {
        do {
            guard let product = try await Product.products(for: [productId]).first else {
                iapLog("stage=sk_purchase_result result=failed elapsed_ms=\(iapElapsedMs(since: started))")
                sendFailure(callback, context, code: "product_not_found")
                return
            }
            guard product.type == .autoRenewable,
                  let subscription = product.subscription else {
                iapLog("stage=sk_purchase_result result=failed elapsed_ms=\(iapElapsedMs(since: started))")
                sendFailure(callback, context, code: "invalid_product")
                return
            }
            let outcome = try await product.purchase(options: [.appAccountToken(uuid)])
            switch outcome {
            case .success(let verification):
                switch verification {
                case .verified(let transaction):
                    let expired: Bool = {
                        guard let expiration = transaction.expirationDate else {
                            return false
                        }
                        return expiration <= Date()
                    }()
                    let environmentLabel: String
                    if #available(iOS 16.0, *) {
                        environmentLabel = iapEnvironmentLabel(transaction.environment)
                    } else {
                        environmentLabel = "Unknown"
                    }
                    let renewalInfo = await iapFetchRenewalInfo(
                        subscriptionGroupID: subscription.subscriptionGroupID,
                        originalTransactionID: transaction.originalID
                    )
                    let willAutoRenewLabel: String = {
                        guard let willAutoRenew = renewalInfo?.willAutoRenew else {
                            return "unknown"
                        }
                        return willAutoRenew ? "true" : "false"
                    }()
                    iapLog(
                        "stage=sk_purchase_verified env=\(environmentLabel) revoked=\(transaction.revocationDate != nil) expired=\(expired) product_matches_target=\(transaction.productID == productId) is_upgraded=\(transaction.isUpgraded) renewal_found=\(renewalInfo != nil) renewal_current_is_target=\(renewalInfo?.currentProductId == productId) renewal_preference_is_target=\(renewalInfo?.autoRenewPreference == productId) will_auto_renew=\(willAutoRenewLabel)"
                    )
                    // Deliberately not finished here: Rust finishes only after
                    // the server outcome is recorded (or the id is durably
                    // staged), so a kill/cancel before that cannot lose a paid
                    // transaction.
                    let expirationDate: Int64? = transaction.expirationDate.map {
                        Int64(($0.timeIntervalSince1970 * 1000).rounded())
                    }
                    let payload = BridgePurchaseResult(
                        result: "purchased",
                        transactionId: String(transaction.id),
                        originalTransactionId: String(transaction.originalID),
                        productId: transaction.productID,
                        isUpgraded: transaction.isUpgraded,
                        expirationDate: expirationDate,
                        renewalInfo: renewalInfo
                    )
                    iapLog("stage=sk_purchase_result result=purchased elapsed_ms=\(iapElapsedMs(since: started))")
                    sendSuccess(callback, context, payload)
                case .unverified(_, let error):
                    iapLog("stage=sk_purchase_unverified reason=\(iapVerificationErrorLabel(error))")
                    iapLog("stage=sk_purchase_result result=failed elapsed_ms=\(iapElapsedMs(since: started))")
                    sendFailure(callback, context, code: "verification_failed")
                }
            case .pending:
                iapLog("stage=sk_purchase_result result=pending elapsed_ms=\(iapElapsedMs(since: started))")
                sendSuccess(
                    callback,
                    context,
                    BridgePurchaseResult(result: "pending", transactionId: nil, originalTransactionId: nil)
                )
            case .userCancelled:
                iapLog("stage=sk_purchase_result result=cancelled elapsed_ms=\(iapElapsedMs(since: started))")
                sendSuccess(
                    callback,
                    context,
                    BridgePurchaseResult(result: "cancelled", transactionId: nil, originalTransactionId: nil)
                )
            @unknown default:
                iapLog("stage=sk_purchase_result result=failed elapsed_ms=\(iapElapsedMs(since: started))")
                sendFailure(callback, context, code: "purchase_failed")
            }
        } catch {
            iapLog("stage=sk_purchase_result result=failed elapsed_ms=\(iapElapsedMs(since: started))")
            sendFailure(callback, context, code: "purchase_failed")
        }
    }
}

/// Recognizes every cancellation shape StoreKit/App Store sync may throw:
/// StoreKit 2's `StoreKitError.userCancelled`, Swift's `CancellationError`,
/// StoreKit 1 `SKErrorDomain` cancellation codes, and `NSURLErrorCancelled`.
private func isRestoreCancellation(_ error: Error) -> Bool {
    if error is CancellationError {
        return true
    }
    if let storeKitError = error as? StoreKitError {
        if case .userCancelled = storeKitError {
            return true
        }
    }
    let nsError = error as NSError
    if nsError.domain == SKErrorDomain {
        if nsError.code == SKError.Code.paymentCancelled.rawValue
            || nsError.code == SKError.Code.overlayCancelled.rawValue {
            return true
        }
    }
    if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
        return true
    }
    return false
}

/// Restores purchases: `AppStore.sync()` followed by every verified entry in
/// `Transaction.currentEntitlements`. Transactions stay unfinished; returned
/// ids are submitted by the UI and finished by `keel_storekit_finish` once
/// Rust records each server outcome. User cancellation of the App Store sheet
/// is a successful empty result with `cancelled: true`, never an error.
@_cdecl("keel_storekit_restore")
func keelStoreKitRestore(
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?
) {
    ensureUpdatesListener()

    Task {
        do {
            try await AppStore.sync()
            var transactionIds = Set<String>()
            var originalTransactionIds = Set<String>()
            for await result in Transaction.currentEntitlements {
                if case .verified(let transaction) = result {
                    transactionIds.insert(String(transaction.id))
                    originalTransactionIds.insert(String(transaction.originalID))
                }
            }
            let payload = BridgeRestoreResult(
                transactionIds: transactionIds.sorted(),
                originalTransactionIds: originalTransactionIds.sorted()
            )
            sendSuccess(callback, context, payload)
        } catch {
            if isRestoreCancellation(error) {
                let payload = BridgeRestoreResult(
                    transactionIds: [],
                    originalTransactionIds: [],
                    cancelled: true
                )
                sendSuccess(callback, context, payload)
            } else {
                sendFailure(callback, context, code: "restore_failed")
            }
        }
    }
}

/// Explicit failures for the StoreKit 2 manage-subscriptions sheet.
enum ManageSubscriptionsBridgeError: String, Equatable {
    case noActiveScene = "no_active_scene"
    case manageFailed = "manage_failed"
}

/// Selects the active foreground window scene used to present system UI.
/// Background/unattached scenes are ignored; foreground-active key windows win.
@MainActor
private func keelActiveManageScene() -> UIWindowScene? {
    let scenes = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .filter {
            $0.activationState == .foregroundActive
                || $0.activationState == .foregroundInactive
        }
    return scenes.first { $0.activationState == .foregroundActive && $0.keyWindow != nil }
        ?? scenes.first { $0.activationState == .foregroundActive }
        ?? scenes.first { $0.keyWindow != nil }
        ?? scenes.first
}

/// Runs manage-subscriptions presentation with injectable scene/presenter
/// hooks so failure paths are testable without a real StoreKit sheet.
@MainActor
func keelManageSubscriptionsOutcome<Scene>(
    activeScene: () -> Scene?,
    present: (Scene) async throws -> Void
) async -> ManageSubscriptionsBridgeError? {
    guard let scene = activeScene() else {
        return .noActiveScene
    }
    do {
        try await present(scene)
        return nil
    } catch {
        return .manageFailed
    }
}

/// Presents the App Store system manage-subscriptions sheet on the active
/// foreground scene via StoreKit 2. Resolves UIKit on the main actor and
/// awaits the async StoreKit call without blocking the main thread; replies
/// exactly once with `{}` or an explicit error code.
@_cdecl("keel_storekit_manage_subscriptions")
func keelStoreKitManageSubscriptions(
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?
) {
    Task { @MainActor in
        let started = Date()
        let failure = await keelManageSubscriptionsOutcome(
            activeScene: keelActiveManageScene,
            present: { try await AppStore.showManageSubscriptions(in: $0) }
        )
        if let failure {
            iapLog(
                "stage=sk_manage_result result=failed code=\(failure.rawValue) elapsed_ms=\(iapElapsedMs(since: started))"
            )
            sendFailure(callback, context, code: failure.rawValue)
        } else {
            iapLog("stage=sk_manage_result result=ok elapsed_ms=\(iapElapsedMs(since: started))")
            sendSuccess(callback, context, BridgeManageResult())
        }
    }
}

/// Drains verified transactions collected by the `Transaction.updates`
/// listener plus any unfinished transactions redelivered by StoreKit. Nothing
/// is finished here: Rust records the server outcome and calls
/// `keel_storekit_finish` for each id.
@_cdecl("keel_storekit_pending")
func keelStoreKitPending(
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?
) {
    ensureUpdatesListener()
    let drained = PendingTransactionStore.shared.drain()
    Task {
        var transactions = drained
        var seen = Set(drained.map { String($0.id) })
        for await result in Transaction.unfinished {
            if case .verified(let transaction) = result {
                let id = String(transaction.id)
                if !seen.contains(id) {
                    seen.insert(id)
                    transactions.append(transaction)
                }
            }
        }
        PendingTransactionStore.shared.markDelivered(seen)
        iapLog("stage=sk_pending_yield count=\(transactions.count)")
        let payload = transactions.map {
            BridgePendingTransaction(
                transactionId: String($0.id),
                originalTransactionId: String($0.originalID)
            )
        }
        sendSuccess(callback, context, payload)
    }
}

/// Read-only snapshot of verified unfinished transaction ids for one original
/// transaction id chain. Does not drain `PendingTransactionStore`, mark ids
/// delivered, or finish anything.
@_cdecl("keel_storekit_unfinished_snapshot")
func keelStoreKitUnfinishedSnapshot(
    _ originalTransactionIdPointer: UnsafePointer<CChar>?,
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?
) {
    let originalId = originalTransactionIdPointer.map { String(cString: $0) } ?? ""
    let trimmed = originalId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 64 else {
        iapLog("stage=sk_unfinished_snapshot failed=invalid_transaction")
        sendFailure(callback, context, code: "invalid_transaction")
        return
    }
    Task {
        let maxSnapshotIds = 64
        var ids = Set<String>()
        var invalid = false
        var skippedUnverified = 0
        transactionLoop: for await result in Transaction.unfinished {
            switch result {
            case .unverified:
                skippedUnverified += 1
            case .verified(let transaction):
                guard String(transaction.originalID) == trimmed else {
                    continue
                }
                let id = String(transaction.id)
                guard !id.isEmpty, id.count <= 64, !ids.contains(id) else {
                    invalid = true
                    break transactionLoop
                }
                ids.insert(id)
                if ids.count > maxSnapshotIds {
                    invalid = true
                    break transactionLoop
                }
            }
        }
        if skippedUnverified > 0 {
            iapLog(
                "stage=sk_unfinished_snapshot unverified_skipped=\(skippedUnverified)"
            )
        }
        if invalid {
            iapLog("stage=sk_unfinished_snapshot failed=invalid_transaction")
            sendFailure(callback, context, code: "invalid_transaction")
            return
        }
        let snapshot = ids.sorted()
        iapLog("stage=sk_unfinished_snapshot count=\(snapshot.count)")
        sendSuccess(callback, context, snapshot)
    }
}

enum FinishTargetKind: Int32 {
    case transaction = 0
    case originalTransaction = 1
}

struct FinishCandidate {
    let id: String
    let originalID: String
}

func finishMatchIndices(
    _ candidates: [FinishCandidate],
    identifier: String,
    kind: FinishTargetKind
) -> [Int] {
    candidates.indices.filter { index in
        let candidate = candidates[index]
        switch kind {
        case .transaction:
            return candidate.id == identifier
        case .originalTransaction:
            return candidate.originalID == identifier
        }
    }
}

/// Finishes verified unfinished transactions for one identifier after Rust
/// recorded its server outcome or durably staged it. A transaction id target
/// finishes only exact transaction id matches; an original transaction id
/// target finishes every unfinished transaction in that chain (including the
/// first transaction whose id equals the original id). Already-finished/absent
/// ids answer `{ "finished": false }` as success. `Transaction.currentEntitlements`
/// is never finished: it can contain a different active entitlement
/// transaction in the same renewal chain.
private func finishStoreKitTransaction(
    _ identifier: String,
    _ kind: FinishTargetKind
) async -> Bool {
    var unfinished: [(transaction: Transaction, candidate: FinishCandidate)] = []
    for await result in Transaction.unfinished {
        guard case .verified(let transaction) = result else { continue }
        unfinished.append((
            transaction: transaction,
            candidate: FinishCandidate(
                id: String(transaction.id),
                originalID: String(transaction.originalID)
            )
        ))
    }
    let matches = finishMatchIndices(
        unfinished.map(\.candidate),
        identifier: identifier,
        kind: kind
    )
    guard !matches.isEmpty else { return false }
    for index in matches {
        await unfinished[index].transaction.finish()
    }
    return true
}

@_cdecl("keel_storekit_finish")
func keelStoreKitFinish(
    _ identifierPointer: UnsafePointer<CChar>?,
    _ targetKindRaw: Int32,
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?
) {
    let identifier = identifierPointer.map { String(cString: $0) } ?? ""
    let trimmed = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 64 else {
        iapLog("stage=sk_finish_result finished=false target=invalid")
        sendFailure(callback, context, code: "invalid_transaction")
        return
    }
    guard let kind = FinishTargetKind(rawValue: targetKindRaw) else {
        iapLog("stage=sk_finish_result finished=false target=invalid")
        sendFailure(callback, context, code: "invalid_transaction")
        return
    }
    let target = kind == .transaction ? "transaction" : "original"
    Task {
        let finished = await finishStoreKitTransaction(trimmed, kind)
        iapLog("stage=sk_finish_result finished=\(finished) target=\(target)")
        sendSuccess(callback, context, BridgeFinishResult(finished: finished))
    }
}

/// Drops queued copies of already-finished transactions from
/// `PendingTransactionStore` and marks them delivered. `targetKindRaw` 0 treats
/// the comma-separated identifiers as exact transaction ids; 1 treats them as
/// original transaction ids (snapshot-unavailable fallback).
@_cdecl("keel_storekit_discard_queued")
func keelStoreKitDiscardQueued(
    _ identifiersPointer: UnsafePointer<CChar>?,
    _ targetKindRaw: Int32,
    _ callback: RawCallback,
    _ context: UnsafeMutableRawPointer?
) {
    let joined = identifiersPointer.map { String(cString: $0) } ?? ""
    guard let kind = FinishTargetKind(rawValue: targetKindRaw) else {
        iapLog("stage=sk_discard_queued failed=invalid_transaction")
        sendFailure(callback, context, code: "invalid_transaction")
        return
    }
    let tokens = joined.split(separator: ",", omittingEmptySubsequences: false).map {
        String($0).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard !tokens.isEmpty, tokens.allSatisfy({ !$0.isEmpty && $0.count <= 64 }) else {
        iapLog("stage=sk_discard_queued failed=invalid_transaction")
        sendFailure(callback, context, code: "invalid_transaction")
        return
    }
    let unique = Set(tokens)
    let discarded = PendingTransactionStore.shared.discard(
        transactionIds: kind == .transaction ? unique : [],
        originalIds: kind == .originalTransaction ? unique : []
    )
    let target = kind == .transaction ? "transaction" : "original"
    iapLog("stage=sk_discard_queued target=\(target) count=\(discarded)")
    sendSuccess(callback, context, BridgeDiscardQueuedResult(discarded: discarded))
}
