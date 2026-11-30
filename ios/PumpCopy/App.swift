import SwiftUI

@main
struct PumpCopyApp: App {
    @StateObject private var api = API()
    @StateObject private var phantom = Phantom()

    var body: some Scene {
        WindowGroup {
            TabView {
                DashboardView().tabItem { Label("الرئيسية", systemImage: "chart.line.uptrend.xyaxis") }
                TradersView().tabItem { Label("المتداولون", systemImage: "person.3") }
                HistoryView().tabItem { Label("السجل", systemImage: "list.bullet") }
                WalletView().tabItem { Label("المحفظة", systemImage: "wallet.pass") }
                SettingsView().tabItem { Label("الإعدادات", systemImage: "gear") }
            }
            .environmentObject(api)
            .environmentObject(phantom)
            .environment(\.layoutDirection, .rightToLeft)
            .onOpenURL { phantom.handle($0) }
        }
    }
}
