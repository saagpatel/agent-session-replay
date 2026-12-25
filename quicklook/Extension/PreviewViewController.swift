import AppKit
import QuickLookUI
#if canImport(SessionStripCore)
import SessionStripCore
#endif

/// View-based Quick Look preview. A view is used rather than a data reply so
/// the strip follows light and dark mode live and VoiceOver can read it.
final class PreviewViewController: NSViewController, QLPreviewingController {
    /// Counts the requests, so a slow scan never covers the file that was asked for after it.
    private var request = 0

    override func loadView() {
        view = NSView(frame: NSRect(origin: .zero, size: PreviewContentView.preferredSize))
        preferredContentSize = PreviewContentView.preferredSize
    }

    func preparePreviewOfFile(at url: URL, completionHandler handler: @escaping (Error?) -> Void) {
        request += 1
        let mine = request
        DispatchQueue.global(qos: .userInitiated).async {
            guard let scan = try? SessionStrip.scan(fileAt: url) else {
                DispatchQueue.main.async { handler(CocoaError(.fileReadUnknown)) }
                return
            }
            let name = url.lastPathComponent
            DispatchQueue.main.async {
                guard mine == self.request else { return handler(CocoaError(.userCancelled)) }
                self.view.subviews.forEach { $0.removeFromSuperview() }
                let content = PreviewContentView(fileName: name, scan: scan)
                content.frame = self.view.bounds
                content.autoresizingMask = [.width, .height]
                self.view.addSubview(content)
                handler(nil)
            }
        }
    }
}
