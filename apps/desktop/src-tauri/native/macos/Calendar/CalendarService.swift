import Foundation

protocol CalendarBackend {
    var canRead: Bool { get }
    func access(probe: Bool, callID: String) -> CalendarCode?
    // nil selects the current system default. A lookup always uses the pinned identifier.
    func writableID(_ id: String?) -> String?
    func events(in id: String, from: Int64, to: Int64, marker: String?) -> CalendarQuery
    func save(_ event: NewEvent, validate: () -> CalendarCode?) -> CalendarReply
}

// Half-open intervals. An unrepresentable end must block the window, never trap across FFI.
@_cdecl("aria_next_start")
func nextStart(_ start: Int64, _ duration: Int64, _ from: Double, _ to: Double) -> Int64 {
    if from >= Double(start) + Double(duration) || to <= Double(start) { return start }
    return Int64(exactly: (to / 60000).rounded(.up) * 60000) ?? .max
}

struct CalendarService {
    let backend: any CalendarBackend
    let now: () -> Double

    func perform(_ request: CalendarRequest) -> CalendarReply {
        if let deadline = request.deadline, now() >= Double(deadline) { return CalendarReply(code: .expired) }
        let probe = request.mode == .probe
        let lookup = request.mode == .lookup
        if let error = backend.access(probe: probe, callID: request.callId) {
            return CalendarReply(code: error)
        }
        let target = request.system && !lookup ? nil : request.native
        guard let id = backend.writableID(target) else { return CalendarReply(code: .unavailable) }
        if request.mode == .create && id != request.native { return CalendarReply(code: .changed) }

        let marker = "aria://calendar/" + request.callId
        let until = request.until ?? request.end
        let result = backend.events(in: id, from: request.start, to: until, marker: probe ? nil : marker)
        guard backend.canRead else { return CalendarReply(code: .unknown) }
        switch result {
        case .failed: return CalendarReply(code: .unknown)
        case .found(let eventID): return .receipt(eventID)
        case .busy(let intervals):
            // A moved, deleted or unsynced event is not proof that the write never happened.
            guard !lookup else { return CalendarReply(code: .unknown) }
            let duration = request.end - request.start
            var start = request.start
            for interval in intervals.sorted(by: { $0.start < $1.start }) {
                start = nextStart(start, duration, interval.start, interval.end)
                if start > until - duration { return CalendarReply(code: .conflict) }
            }
            guard Double(start) > now() else { return CalendarReply(code: .conflict) }
            if probe { return CalendarReply(code: .free, start: start, native: id) }
            guard start == request.start else { return CalendarReply(code: .conflict) }
        }

        guard let title = request.title, let deadline = request.deadline else {
            return CalendarReply(code: .denied)
        }
        let event = NewEvent(
            calendarID: id, title: title, start: request.start, end: request.end, marker: marker, reminder: request.reminder)
        return backend.save(event) {
            guard backend.canRead else { return .accessDenied }
            guard let current = backend.writableID(target) else { return .unavailable }
            guard current == id else { return .changed }
            if let minutes = request.reminder, now() >= Double(request.start) - Double(minutes * 60000) { return .expired }
            guard now() < Double(deadline) else { return .expired }
            return nil
        }
    }
}
