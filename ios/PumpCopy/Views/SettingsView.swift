import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var api: API
    @State private var cfg: EngineConfig?
    @State private var message: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("الخادم") {
                    TextField("https://your-server.example.com", text: $api.baseURL)
                        .textInputAutocapitalization(.never).keyboardType(.URL).environment(\.layoutDirection, .leftToRight)
                    SecureField("رمز الدخول API_TOKEN", text: $api.token).environment(\.layoutDirection, .leftToRight)
                    Button("حفظ واختبار") { api.save(); Task { await load() } }
                }
                if let c = Binding($cfg) {
                    Section("قواعد التداول") {
                        Stepper("مبلغ الدخول: \(Int(c.wrappedValue.entryEur)) €", value: c.entryEur, in: 10...500, step: 10)
                        Stepper("تبديل المتداول بعد \(c.wrappedValue.maxConsecutiveLosses) خسارة", value: c.maxConsecutiveLosses, in: 1...10)
                        Stepper("وقف الخسارة: \(Int(c.wrappedValue.stopLossPct * 100))%", value: c.stopLossPct, in: 0.05...0.9, step: 0.05)
                        Stepper("أقصى صفقات مفتوحة: \(c.wrappedValue.maxOpenPositions)", value: c.maxOpenPositions, in: 1...10)
                        Stepper("حد الخسارة اليومي: \(Int(c.wrappedValue.dailyLossLimitEur)) €", value: c.dailyLossLimitEur, in: 25...1000, step: 25)
                        Button("حفظ القواعد") { Task { await saveConfig() } }
                    }
                    Section {
                        Text("الوضع: \(c.wrappedValue.mode == "mainnet" ? "أموال حقيقية" : "محاكاة")")
                        Text("تغيير الوضع إلى أموال حقيقية يتم فقط من الخادم وبموافقة صريحة، وليس من التطبيق.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                if let message { Text(message) }
            }
            .navigationTitle("الإعدادات")
            .task { await load() }
        }
    }

    private func load() async {
        guard api.isConfigured else { return }
        do { cfg = try await api.state().config; message = "متصل ✓" } catch { message = error.localizedDescription }
    }

    private func saveConfig() async {
        guard let c = cfg else { return }
        do {
            cfg = try await api.updateConfig([
                "entryEur": c.entryEur, "maxConsecutiveLosses": c.maxConsecutiveLosses, "stopLossPct": c.stopLossPct,
                "maxOpenPositions": c.maxOpenPositions, "dailyLossLimitEur": c.dailyLossLimitEur,
            ]).config
            message = "تم الحفظ ✓"
        } catch { message = error.localizedDescription }
    }
}
