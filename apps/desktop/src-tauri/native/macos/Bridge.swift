import Foundation

func calendarResponse(
    _ input: Data, backend: @autoclosure () -> any CalendarBackend,
    now: @escaping () -> Double
) -> CalendarReply {
    guard let request = try? JSONDecoder().decode(CalendarRequest.self, from: input), request.isValid else {
        return CalendarReply(code: .denied)
    }
    // Avoid opening an event store for stale work. The service checks again after opening.
    if let deadline = request.deadline, now() >= Double(deadline) { return CalendarReply(code: .expired) }
    return CalendarService(backend: backend(), now: now).perform(request)
}

// Rust lends the input for this call and owns the returned strdup allocation.
@_cdecl("aria_calendar")
public func ariaCalendar(_ input: UnsafePointer<CChar>?) -> UnsafeMutablePointer<CChar>? {
    guard let input else { return nil }
    return autoreleasepool {
        let data = Data(bytes: input, count: strlen(input))
        let reply = calendarResponse(
            data, backend: EventKitBackend(), now: { Date().timeIntervalSince1970 * 1000 })
        guard let encoded = try? JSONEncoder().encode(reply) else { return nil }
        return String(decoding: encoded, as: UTF8.self).withCString { strdup($0) }
    }
}
