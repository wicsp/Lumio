import AppKit
import SwiftUI

/// Design tokens for Lumio Native 2.0 (Warm Editorial Light + Obsidian Studio Dark).
enum WorkspaceTheme {
    private static func dynamic(light: NSColor, dark: NSColor) -> NSColor {
        NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
        }
    }

    private static func hex(_ value: UInt32, alpha: CGFloat = 1) -> NSColor {
        NSColor(
            srgbRed: CGFloat((value >> 16) & 0xFF) / 255,
            green: CGFloat((value >> 8) & 0xFF) / 255,
            blue: CGFloat(value & 0xFF) / 255,
            alpha: alpha
        )
    }

    // MARK: - AppKit Semantic Colors

    static let canvasNS = dynamic(light: hex(0xF3F2EE), dark: hex(0x131416))
    static let paperNS = dynamic(light: hex(0xFCFBF9), dark: hex(0x1C1E22))
    static let paperDimNS = dynamic(light: hex(0xF7F6F2), dark: hex(0x181A1D))
    static let discussionNS = dynamic(light: hex(0xF8F8F6), dark: hex(0x16181B))
    static let userTurnNS = dynamic(light: hex(0xEFECE6), dark: hex(0x22252A))
    static let composerNS = dynamic(light: hex(0xFFFFFF), dark: hex(0x1F2227))
    static let codeBlockNS = dynamic(light: hex(0xF1EFE9), dark: hex(0x24272D))
    static let quoteTintNS = dynamic(light: hex(0x0E746B, alpha: 0.05), dark: hex(0x4FD1C5, alpha: 0.07))

    static let borderSubtleNS = dynamic(
        light: NSColor(white: 0, alpha: 0.075),
        dark: NSColor(white: 1, alpha: 0.085)
    )
    static let borderFocusedNS = dynamic(
        light: hex(0x0E746B, alpha: 0.28),
        dark: hex(0x4FD1C5, alpha: 0.30)
    )
    static let hoverFillNS = dynamic(
        light: NSColor(white: 0, alpha: 0.055),
        dark: NSColor(white: 1, alpha: 0.075)
    )

    static let accentNS = dynamic(light: hex(0x0E746B), dark: hex(0x4FD1C5))
    static let accentSoftNS = dynamic(
        light: hex(0x0E746B, alpha: 0.11),
        dark: hex(0x4FD1C5, alpha: 0.16)
    )
    static let approvalNS = dynamic(light: hex(0xC27803), dark: hex(0xF59E0B))
    static let successNS = dynamic(light: hex(0x15803D), dark: hex(0x4ADE80))
    static let dangerNS = dynamic(light: hex(0xDC2626), dark: hex(0xF87171))

    // MARK: - SwiftUI Semantic Colors

    static let canvas = Color(nsColor: canvasNS)
    static let paper = Color(nsColor: paperNS)
    static let paperDim = Color(nsColor: paperDimNS)
    static let discussion = Color(nsColor: discussionNS)
    static let userTurn = Color(nsColor: userTurnNS)
    static let composer = Color(nsColor: composerNS)
    static let codeBlock = Color(nsColor: codeBlockNS)
    static let borderSubtle = Color(nsColor: borderSubtleNS)
    static let borderFocused = Color(nsColor: borderFocusedNS)
    static let hoverFill = Color(nsColor: hoverFillNS)

    static let accent = Color(nsColor: accentNS)
    static let accentSoft = Color(nsColor: accentSoftNS)
    static let approval = Color(nsColor: approvalNS)
    static let success = Color(nsColor: successNS)
    static let danger = Color(nsColor: dangerNS)

    // MARK: - Layout & Geometry Constants

    static let topBarHeight: CGFloat = 42
    static let paperCornerRadius: CGFloat = 14
    static let cardCornerRadius: CGFloat = 12
    static let composerCornerRadius: CGFloat = 16
    static let sidebarWidth: CGFloat = 236
    static let discussionIdealWidth: CGFloat = 376
}

/// Native macOS vibrancy material wrapper for sidebars and floating overlays.
struct VisualEffectView: NSViewRepresentable {
    let material: NSVisualEffectView.Material
    let blendingMode: NSVisualEffectView.BlendingMode

    init(
        material: NSVisualEffectView.Material = .sidebar,
        blendingMode: NSVisualEffectView.BlendingMode = .behindWindow
    ) {
        self.material = material
        self.blendingMode = blendingMode
    }

    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = material
        view.blendingMode = blendingMode
        view.state = .followsWindowActiveState
        return view
    }

    func updateNSView(_ view: NSVisualEffectView, context: Context) {
        view.material = material
        view.blendingMode = blendingMode
    }
}

/// Compact macOS toolbar icon button with tactile hover pill and subtle active state.
struct ToolbarIconButton: View {
    let systemImage: String
    var help: String = ""
    var active: Bool = false
    var disabled: Bool = false
    var size: CGFloat = 28
    var action: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(
                    disabled ? Color.secondary.opacity(0.35)
                        : (active ? WorkspaceTheme.accent : Color.primary.opacity(hovered ? 0.95 : 0.72))
                )
                .frame(width: size, height: size)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(
                            active ? WorkspaceTheme.accentSoft
                                : (hovered && !disabled ? WorkspaceTheme.hoverFill : Color.clear)
                        )
                )
                .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .help(help)
        .onHover { hovered = $0 }
    }
}
