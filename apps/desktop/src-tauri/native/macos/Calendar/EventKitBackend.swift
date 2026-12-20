import EventKit
import Foundation

private func date(_ ms: Int64) -> Date {
    Date(timeIntervalSince1970: Double(ms) / 1000)
}

// One store per invocation. Only a pending authorization request outlives this instance.
final class EventKitBackend: CalendarBackend {
    private let store = EKEventStore()
    var canRead: Bool { CalendarPermission.status == .full }

    func access(probe: Bool, callID: String) -> CalendarCode? {
        CalendarPermission.shared.check(store: store, probe: probe, callID: callID)
    }

    private func calendar(_ id: String?) -> EKCalendar? {
        let calendar: EKCalendar?
        if let id {
            calendar = store.calendar(withIdentifier: id)
        } else {
            calendar = store.defaultCalendarForNewEvents
        }
        guard let calendar, !calendar.calendarIdentifier.isEmpty, calendar.allowsContentModifications,
            calendar.allowedEntityTypes.contains(.event)
        else { return nil }
        return calendar
    }

    func writableID(_ id: String?) -> String? { calendar(id)?.calendarIdentifier }

    func events(in id: String, from: Int64, to: Int64, marker: String?) -> CalendarQuery {
        guard let target = calendar(id) else { return .failed }
        let predicate = store.predicateForEvents(withStart: date(from), end: date(to), calendars: [target])
        let matches = store.events(matching: predicate)
        if let marker, let prior = matches.first(where: { $0.url?.absoluteString == marker }) {
            return .found(prior.eventIdentifier)
        }
        var busy: [BusyInterval] = []
        for event in matches where event.status != .canceled && event.availability != .free {
            guard let start = event.startDate, let end = event.endDate else { return .failed }
            busy.append(
                BusyInterval(start: start.timeIntervalSince1970 * 1000, end: end.timeIntervalSince1970 * 1000))
        }
        return .busy(busy)
    }

    func save(_ draft: NewEvent, validate: () -> CalendarCode?) -> CalendarReply {
        guard let target = calendar(draft.calendarID), let url = URL(string: draft.marker),
            let zone = TimeZone(identifier: "Asia/Shanghai")
        else { return CalendarReply(code: .unavailable) }
        let event = EKEvent(eventStore: store)
        event.calendar = target
        event.title = draft.title
        event.startDate = date(draft.start)
        event.endDate = date(draft.end)
        event.timeZone = zone
        event.url = url
        if let minutes = draft.reminder {
            event.addAlarm(EKAlarm(relativeOffset: -Double(minutes * 60)))
        }
        if let error = validate() { return CalendarReply(code: error) }
        do {
            try store.save(event, span: .thisEvent, commit: true)
            return .receipt(event.eventIdentifier)
        } catch {
            // A failed save may already have reached the calendar provider.
            return CalendarReply(code: .unknown)
        }
    }
}
