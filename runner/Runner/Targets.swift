import XCTest

/// Short, stable names for element types in snapshots and selectors.
enum ElementTypes {
    static let table: [(XCUIElement.ElementType, String)] = [
        (.any, "any"), (.other, "other"), (.application, "app"), (.group, "group"), (.window, "window"),
        (.sheet, "sheet"), (.alert, "alert"), (.dialog, "dialog"), (.popover, "popover"),
        (.button, "button"), (.radioButton, "radio"), (.checkBox, "checkbox"), (.popUpButton, "popup-button"),
        (.menuButton, "menu-button"), (.toolbarButton, "toolbar-button"), (.link, "link"),
        (.keyboard, "keyboard"), (.key, "key"), (.navigationBar, "nav-bar"), (.tabBar, "tab-bar"),
        (.tabGroup, "tab-group"), (.toolbar, "toolbar"), (.statusBar, "status-bar"), (.table, "table"),
        (.tableRow, "row"), (.collectionView, "collection"), (.scrollView, "scroll-view"),
        (.scrollBar, "scroll-bar"), (.webView, "web-view"), (.cell, "cell"), (.slider, "slider"),
        (.stepper, "stepper"), (.pageIndicator, "page-indicator"), (.progressIndicator, "progress"),
        (.activityIndicator, "activity"), (.segmentedControl, "segmented"), (.picker, "picker"),
        (.pickerWheel, "picker-wheel"), (.datePicker, "date-picker"), (.switch, "switch"), (.toggle, "toggle"),
        (.image, "image"), (.icon, "icon"), (.staticText, "text"), (.textField, "text-field"),
        (.secureTextField, "secure-field"), (.searchField, "search-field"), (.textView, "text-view"),
        (.menu, "menu"), (.menuItem, "menu-item"), (.map, "map"), (.tab, "tab"),
        (.incrementArrow, "increment"), (.decrementArrow, "decrement"),
    ]

    private static let names: [XCUIElement.ElementType: String] = Dictionary(table, uniquingKeysWith: { a, _ in a })

    private static let aliases: [String: String] = [
        "application": "app", "statictext": "text", "textfield": "text-field", "securetextfield": "secure-field",
        "searchfield": "search-field", "textview": "text-view", "navigationbar": "nav-bar",
        "collectionview": "collection", "scrollview": "scroll-view", "webview": "web-view",
        "segmentedcontrol": "segmented", "progressindicator": "progress", "activityindicator": "activity",
        "radiobutton": "radio", "tablerow": "row", "incrementarrow": "increment", "decrementarrow": "decrement",
        "popupbutton": "popup-button", "menubutton": "menu-button", "toolbarbutton": "toolbar-button",
        "tabbar": "tab-bar", "tabgroup": "tab-group", "statusbar": "status-bar", "scrollbar": "scroll-bar",
        "pageindicator": "page-indicator", "pickerwheel": "picker-wheel", "datepicker": "date-picker",
        "menuitem": "menu-item",
    ]

    private static let byName: [String: XCUIElement.ElementType] = {
        var out: [String: XCUIElement.ElementType] = [:]
        for (type, name) in table {
            out[name] = type
            out[name.replacingOccurrences(of: "-", with: "")] = type
        }
        return out
    }()

    static func name(_ type: XCUIElement.ElementType) -> String {
        names[type] ?? "type\(type.rawValue)"
    }

    static func parse(_ text: String) -> XCUIElement.ElementType? {
        let key = text.lowercased()
        if let type = byName[key] { return type }
        let squashed = key.replacingOccurrences(of: "-", with: "")
        if let alias = aliases[squashed] { return byName[alias] }
        return byName[squashed]
    }
}

/// Picks elements by accessibility identifier, label (exact or a regular expression) and type.
struct Selector {
    var id: String?
    var label: String?
    var labelPattern: NSRegularExpression?
    var labelPatternSource: String?
    var type: XCUIElement.ElementType?
    var index: Int?

    var isEmpty: Bool { id == nil && label == nil && labelPattern == nil && type == nil }

    var description: String {
        var parts: [String] = []
        if let type { parts.append("[\(ElementTypes.name(type))]") }
        if let id { parts.append("#\(id)") }
        if let label { parts.append("\"\(label)\"") }
        if let labelPatternSource { parts.append("label~/\(labelPatternSource)/") }
        if let index { parts.append("index \(index)") }
        return parts.joined(separator: " ")
    }

    func matches(_ element: Element) -> Bool {
        if let type, element.type != type { return false }
        if let id, element.identifier != id { return false }
        if let label, element.label != label { return false }
        if let labelPattern {
            let text = element.label
            if labelPattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) == nil { return false }
        }
        return true
    }

    /// `{"id": …, "label": …, "labelPattern": …, "type": …, "index": …}`; nil when none is given.
    static func parse(_ raw: [String: Any]) throws -> Selector? {
        var selector = Selector()
        selector.id = raw["id"] as? String
        selector.label = raw["label"] as? String
        if let pattern = raw["labelPattern"] as? String {
            do {
                selector.labelPattern = try NSRegularExpression(pattern: pattern)
                selector.labelPatternSource = pattern
            } catch {
                throw RunnerError.badRequest("labelPattern is not a valid regular expression: \(pattern)")
            }
        }
        if let typeName = raw["type"] as? String {
            guard let type = ElementTypes.parse(typeName) else { throw RunnerError.badRequest("Unknown element type \"\(typeName)\".") }
            selector.type = type
        }
        selector.index = (raw["index"] as? NSNumber)?.intValue
        return selector.isEmpty ? nil : selector
    }
}

/// What an action is aimed at.
enum Target {
    /// `@e12`, or `@e12~s4` pinned to the snapshot generation it came from.
    case ref(Int, generation: Int?)
    case selector(Selector)
    /// Screen coordinates in points, as snapshot frames give them.
    case point(CGPoint)

    static func parseRef(_ text: String) -> (Int, Int?)? {
        let pattern = #"^@?e(\d+)(?:~s(\d+))?$"#
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let refRange = Range(match.range(at: 1), in: text),
              let ref = Int(text[refRange])
        else { return nil }
        let generation = Range(match.range(at: 2), in: text).flatMap { Int(text[$0]) }
        return (ref, generation)
    }

    /// Reads `ref`, then a selector, then `x`/`y` from a command's arguments.
    static func parse(_ args: Args) throws -> Target? {
        if let ref = args.string("ref") {
            guard let (n, generation) = parseRef(ref) else {
                throw RunnerError.badRequest("ref must look like @e12 or @e12~s4; got \(ref).")
            }
            return .ref(n, generation: generation)
        }
        if let selector = try Selector.parse(args.raw) {
            return .selector(selector)
        }
        if let x = args.double("x"), let y = args.double("y") {
            return .point(CGPoint(x: x, y: y))
        }
        return nil
    }
}
