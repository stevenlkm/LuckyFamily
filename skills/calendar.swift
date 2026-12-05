import Foundation
import EventKit

let args = CommandLine.arguments
let targetCalendarName = args.count > 1 ? args[1].trimmingCharacters(in: .whitespacesAndNewlines) : ""
let hoursAhead = args.count > 2 ? (Double(args[2]) ?? 24.0) : 24.0

let store = EKEventStore()
let semaphore = DispatchSemaphore(value: 0)
var accessGranted = false

if #available(macOS 14.0, *) {
    store.requestFullAccessToEvents { granted, error in
        if let error = error {
            fputs("ERROR: \(error.localizedDescription)\n", stderr)
        }
        accessGranted = granted
        semaphore.signal()
    }
} else {
    store.requestAccess(to: .event) { granted, error in
        if let error = error {
            fputs("ERROR: \(error.localizedDescription)\n", stderr)
        }
        accessGranted = granted
        semaphore.signal()
    }
}

semaphore.wait()

if !accessGranted {
    fputs("ERROR: Calendar access is denied in macOS System Settings -> Privacy & Security -> Calendars\n", stderr)
    exit(1)
}

let allCalendars = store.calendars(for: .event)
var selectedCalendars: [EKCalendar] = []

if targetCalendarName.isEmpty || targetCalendarName.lowercased() == "all" {
    selectedCalendars = allCalendars
} else {
    selectedCalendars = allCalendars.filter { $0.title.caseInsensitiveCompare(targetCalendarName) == .orderedSame }
    if selectedCalendars.isEmpty {
        let availableNames = allCalendars.map { $0.title }.joined(separator: ", ")
        fputs("ERROR: 找不到名為 '\(targetCalendarName)' 的行事曆。目前可用的行事曆有: [\(availableNames)]\n", stderr)
        exit(1)
    }
}

let now = Date()
let endDate = now.addingTimeInterval(hoursAhead * 3600.0)
let predicate = store.predicateForEvents(withStart: now, end: endDate, calendars: selectedCalendars)
let events = store.events(matching: predicate).sorted { $0.startDate < $1.startDate }

let isoFormatter = ISO8601DateFormatter()
isoFormatter.timeZone = TimeZone.current

let displayFormatter = DateFormatter()
displayFormatter.dateFormat = "yyyy-MM-dd HH:mm"
displayFormatter.timeZone = TimeZone.current

var outputList: [[String: Any]] = []

for event in events {
    // 略過已取消的行程
    if event.status == .canceled { continue }
    
    let minutesUntilStart = Int(round(event.startDate.timeIntervalSince(now) / 60.0))
    
    let item: [String: Any] = [
        "id": event.eventIdentifier ?? UUID().uuidString,
        "title": event.title ?? "(無標題行程)",
        "calendar": event.calendar.title,
        "isAllDay": event.isAllDay,
        "startISO": isoFormatter.string(from: event.startDate),
        "endISO": isoFormatter.string(from: event.endDate),
        "startTime": displayFormatter.string(from: event.startDate),
        "endTime": displayFormatter.string(from: event.endDate),
        "minutesUntilStart": minutesUntilStart,
        "location": event.location ?? "",
        "notes": event.notes ?? ""
    ]
    outputList.append(item)
}

do {
    let jsonData = try JSONSerialization.data(withJSONObject: outputList, options: [.prettyPrinted])
    if let jsonString = String(data: jsonData, encoding: .utf8) {
        print(jsonString)
        exit(0)
    }
} catch {
    fputs("ERROR: JSON serialization failed: \(error.localizedDescription)\n", stderr)
    exit(1)
}