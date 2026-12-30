import AppKit

// Render the existing Lumio artwork at each macOS size, with the standard
// 824-point artwork area on a 1024-point canvas.
let source = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
guard let icon = NSImage(contentsOf: source) else { throw CocoaError(.fileReadCorruptFile) }
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0), let context = NSGraphicsContext(bitmapImageRep: bitmap)
        else { throw CocoaError(.fileWriteUnknown) }
        let inset = (CGFloat(pixels) * 100 / 1024).rounded()
        let canvas = CGRect(x: 0, y: 0, width: pixels, height: pixels)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        context.cgContext.clear(canvas)
        let rect = canvas.insetBy(dx: inset, dy: inset)
        let radius = rect.width * 0.23
        NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).addClip()
        context.imageInterpolation = .high
        icon.draw(in: rect)
        NSGraphicsContext.restoreGraphicsState()
        guard let png = bitmap.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
        let suffix = scale == 1 ? "" : "@2x"
        try png.write(to: output.appendingPathComponent("icon_\(size)x\(size)\(suffix).png"))
    }
}
