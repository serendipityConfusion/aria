import Foundation

// No EventKit access or real permissions, even if this process has calendar access.
private final class TestCalendar: CalendarBackend {
    var canRead = true
    var accessError: CalendarCode?
    var defaultID: String? = "local"
    var query: CalendarQuery = .busy([])
    var afterQuery: (() -> Void)?
    var beforeSave: (() -> Void)?
    var requested: [String?] = []
    var saves: [NewEvent] = []
    var receipt: String? = "saved"

    func access(probe: Bool, callID: String) -> CalendarCode? { accessError }
    func writableID(_ id: String?) -> String? {
        requested.append(id)
        return id ?? defaultID
    }
    func events(in id: String, from: Int64, to: Int64, marker: String?) -> CalendarQuery {
        precondition(id == "local" && from == 600000 && to >= 1_200_000)
        precondition(marker == nil || marker == "aria://calendar/test-1")
        afterQuery?()
        return query
    }
    func save(_ event: NewEvent, validate: () -> CalendarCode?) -> CalendarReply {
        beforeSave?()
        if let error = validate() { return CalendarReply(code: error) }
        saves.append(event)
        return .receipt(receipt)
    }
}

private func permissions() {
    var gate = PermissionGate()
    func check(_ status: CalendarAccess, _ id: String, probe: Bool = true, usage: Bool = true) -> PromptDecision
    {
        gate.check(status, probe: probe, callID: id, hasUsage: usage)
    }
    precondition(check(.unknown, "a", probe: false) == .stop(.accessDenied))
    precondition(check(.restricted, "a") == .stop(.restricted))
    precondition(check(.denied, "a") == .stop(.accessDenied))
    precondition(check(.unknown, "a", usage: false) == .stop(.accessTimeout))
    precondition(check(.unknown, "a") == .request)
    precondition(check(.unknown, "b") == .stop(.pending))
    gate.finished()
    precondition(check(.unknown, "a") == .stop(.accessTimeout))
    precondition(check(.writeOnly, "b") == .request)
    gate.finished()
    precondition(check(.writeOnly, "c") == .stop(.accessDenied))
    precondition(check(.full, "c", probe: false) == .allow)
}

private func bridge() {
    precondition(ariaCalendar(nil) == nil)
    // The returned C string must remain valid after the Swift autorelease pool drains.
    for input in ["", "{", "null"] {
        guard let reply = input.withCString({ ariaCalendar($0) }) else {
            preconditionFailure("Missing rejection from the Swift bridge")
        }
        defer { free(reply) }
        precondition(String(cString: reply) == #"{"code":"PERMISSION_DENIED"}"#)
    }
}

@main
enum CalendarTests {
    static func main() throws {
        bridge()
        permissions()
        let probe =
            #"{"mode":"probe","callId":"test-1","system":true,"native":null,"start":600000,"end":1200000,"until":2400000,"deadline":100000,"title":null}"#
        let write =
            #"{"mode":"create","callId":"test-1","system":true,"native":"local","start":600000,"end":1200000,"until":1200000,"deadline":100000,"title":"测试日程"}"#
        let lookup =
            #"{"mode":"lookup","callId":"test-1","system":true,"native":"local","start":600000,"end":1200000}"#
        let fake = TestCalendar()
        var time = 0.0
        func run(_ json: String) -> CalendarReply {
            calendarResponse(Data(json.utf8), backend: fake, now: { time })
        }
        precondition(run("null").code == .denied)
        precondition(
            run(write.replacingOccurrences(of: "1200000", with: "9223372036854775807")).code == .denied)
        precondition(run(write.replacingOccurrences(of: "\"local\"", with: "null")).code == .denied)
        precondition(run(write.replacingOccurrences(of: "测试日程", with: " ")).code == .denied)
        precondition(fake.requested.isEmpty)
        time = 100000
        var openedStore = false
        func openStore() -> TestCalendar {
            openedStore = true
            return fake
        }
        for request in [probe, write] {
            let result = calendarResponse(Data(request.utf8), backend: openStore(), now: { time })
            precondition(result.code == .expired && !openedStore, "Expired requests must not open a store")
        }
        time = 0
        fake.accessError = .pending
        precondition(run(probe).code == .pending && fake.requested.isEmpty)
        fake.accessError = nil
        fake.query = .busy([
            BusyInterval(start: 1_200_000, end: 1_620_000), BusyInterval(start: 1_199_999, end: 1_250_000),
        ])
        let free = run(probe)
        precondition(free.code == .free && free.start == 1_620_000 && free.native == "local")
        precondition(run(write).code == .conflict && fake.saves.isEmpty)
        fake.query = .busy([])
        fake.beforeSave = { fake.canRead = false }
        precondition(run(write).code == .accessDenied && fake.saves.isEmpty)
        fake.canRead = true
        fake.beforeSave = { fake.defaultID = nil }
        precondition(run(write).code == .unavailable && fake.saves.isEmpty)
        fake.defaultID = "local"
        fake.beforeSave = nil
        fake.afterQuery = { fake.defaultID = "changed" }
        precondition(run(write).code == .changed && fake.saves.isEmpty)
        precondition(run(write).code == .changed)
        fake.defaultID = "local"
        fake.afterQuery = { fake.canRead = false }
        precondition(run(write).code == .unknown && fake.saves.isEmpty)
        fake.canRead = true
        fake.afterQuery = { time = 100000 }
        precondition(run(write).code == .expired && fake.saves.isEmpty)
        fake.afterQuery = nil
        time = 0
        fake.query = .failed
        precondition(run(probe).code == .unknown)
        precondition(run(write).code == .unknown && fake.saves.isEmpty)
        fake.query = .busy([])
        precondition(run(lookup).code == .unknown && fake.saves.isEmpty)
        let alarm = write.replacingOccurrences(of: "{", with: "{\"reminder\":5,")
        precondition(run(alarm.replacingOccurrences(of: "reminder\":5", with: "reminder\":7")).code == .denied)
        let saved = run(alarm)
        precondition(fake.saves.first?.reminder == 5)
        precondition(saved.code == .ok && saved.id == "saved" && fake.saves.count == 1)
        let event = fake.saves[0]
        precondition(event.start == 600000 && event.end == 1_200_000 && event.title == "测试日程")
        precondition(event.marker == "aria://calendar/test-1" && event.calendarID == "local")
        fake.query = .found(nil)
        precondition(run(write).code == .unknown && fake.saves.count == 1)
        fake.query = .found("existing")
        precondition(run(write).id == "existing" && fake.saves.count == 1)
        fake.defaultID = "other"
        precondition(run(lookup).id == "existing" && fake.requested.last! == "local")
        fake.query = .busy([])
        fake.receipt = nil
        let legacy = write.replacingOccurrences(of: "true", with: "false")
        precondition(run(legacy).code == .unknown && fake.saves.count == 2)
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(saved)) as? [String: String]
        precondition(encoded == ["code": "OK", "id": "saved"])
        print("Swift 日历测试通过 · 权限、空档、写入复核、去重与回执")
    }
}
