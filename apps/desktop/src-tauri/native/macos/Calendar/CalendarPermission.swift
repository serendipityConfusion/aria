import EventKit
import Foundation

enum CalendarAccess { case full, unknown, writeOnly, restricted, denied }
enum PromptDecision: Equatable {
    case allow, request
    case stop(CalendarCode)
}

struct PermissionGate {
    private var pending = false
    private var lastRequest: String?
    private var attemptedUpgrade = false

    mutating func check(_ status: CalendarAccess, probe: Bool, callID: String, hasUsage: Bool) -> PromptDecision
    {
        if status == .full { return .allow }
        if status == .restricted { return .stop(.restricted) }
        guard probe, status != .denied else { return .stop(.accessDenied) }
        if pending { return .stop(.pending) }
        guard hasUsage, lastRequest != callID else { return .stop(.accessTimeout) }
        if status == .writeOnly {
            guard !attemptedUpgrade else { return .stop(.accessDenied) }
            attemptedUpgrade = true
        }
        lastRequest = callID
        pending = true
        return .request
    }

    mutating func finished() { pending = false }
}

// EventKit can complete on any queue. Only these two fields are shared, both under lock.
// Do not keep the lock while invoking EventKit, or wait for the user on the socket thread.
final class CalendarPermission: @unchecked Sendable {
    static let shared = CalendarPermission()
    private let lock = NSLock()
    private var gate = PermissionGate()
    private var prompt: EKEventStore?

    static var status: CalendarAccess {
        let status = EKEventStore.authorizationStatus(for: .event)
        if #available(macOS 14, *) {
            if status == .fullAccess { return .full }
            if status == .writeOnly { return .writeOnly }
        } else if status == .authorized {
            return .full
        }
        if status == .restricted { return .restricted }
        if status == .notDetermined { return .unknown }
        return .denied
    }

    func check(store: EKEventStore, probe: Bool, callID: String) -> CalendarCode? {
        let usage: String
        if #available(macOS 14, *) {
            usage = "NSCalendarsFullAccessUsageDescription"
        } else {
            usage = "NSCalendarsUsageDescription"
        }
        let hasUsage = (Bundle.main.object(forInfoDictionaryKey: usage) as? String)?.isEmpty == false
        let status = Self.status
        lock.lock()
        let decision = gate.check(status, probe: probe, callID: callID, hasUsage: hasUsage)
        if decision == .request { prompt = store }
        lock.unlock()

        switch decision {
        case .allow: return nil
        case .stop(let code): return code
        case .request:
            let finish: @Sendable (Bool, Error?) -> Void = { [self] _, _ in
                lock.lock()
                prompt = nil
                gate.finished()
                lock.unlock()
            }
            if #available(macOS 14, *) {
                store.requestFullAccessToEvents(completion: finish)
            } else {
                store.requestAccess(to: .event, completion: finish)
            }
            return .pending
        }
    }
}
