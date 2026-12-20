import Foundation

// Local Rust ↔ Swift contract. The server never sees native calendar or event IDs.
struct CalendarRequest: Decodable {
    enum Mode: String, Decodable { case probe, create, lookup }
    let mode: Mode
    let callId: String
    let system: Bool
    let native: String?
    let start: Int64
    let end: Int64
    let until: Int64?
    let deadline: Int64?
    let title: String?
    let reminder: Int?

    var isValid: Bool {
        guard (1...128).contains(callId.utf8.count),
            callId.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }),
            start >= 0, end > start, start % 60000 == 0, end % 60000 == 0,
            (300000...28_800_000).contains(end - start)
        else { return false }
        if let reminder, mode != .create || ![0, 5, 10, 15, 30, 60].contains(reminder) { return false }
        if system && mode == .probe {
            guard native == nil else { return false }
        } else if native?.isEmpty != false {
            return false
        }
        if mode == .lookup { return title == nil && deadline == nil && until == nil }
        guard let until, until >= end, until % 60000 == 0, until - start <= 86_400_000,
            let deadline, deadline > 0
        else { return false }
        if mode == .probe { return title == nil }
        guard until == end, let title else { return false }
        return !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && title.unicodeScalars.count <= 80
            && !title.unicodeScalars.contains { $0.properties.generalCategory == .control }
    }
}

enum CalendarCode: String, Encodable {
    case ok = "OK"
    case free = "FREE"
    case denied = "PERMISSION_DENIED"
    case pending = "ACCESS_PENDING"
    case accessDenied = "CALENDAR_ACCESS_DENIED"
    case accessTimeout = "CALENDAR_ACCESS_TIMEOUT"
    case restricted = "CALENDAR_RESTRICTED"
    case unavailable = "CALENDAR_UNAVAILABLE"
    case changed = "CALENDAR_CHANGED"
    case conflict = "PRECONDITION_CHANGED"
    case expired = "DEADLINE_PASSED"
    case unknown = "UNKNOWN"
}

struct CalendarReply: Encodable {
    let code: CalendarCode
    var start: Int64?
    var native: String?
    var id: String?

    static func receipt(_ id: String?) -> Self {
        guard let id, !id.isEmpty else { return Self(code: .unknown) }
        return Self(code: .ok, id: id)
    }
}

struct BusyInterval {
    let start: Double
    let end: Double
}

enum CalendarQuery {
    case busy([BusyInterval])
    case found(String?)
    case failed
}

struct NewEvent {
    let calendarID: String
    let title: String
    let start: Int64
    let end: Int64
    let marker: String
    let reminder: Int?
}
