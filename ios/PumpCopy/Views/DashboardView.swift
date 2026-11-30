import SwiftUI

struct DashboardView: View {
    @EnvironmentObject var api: API
    @State private var state: EngineState?
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            List {
                if !api.isConfigured {
                    Text("أضف عنوان الخادم ورمز الدخول من تبويب الإعدادات").foregroundStyle(.secondary)
                }
                if let s = state {
                    Section {
                        HStack {
                            Text(s.config.mode == "mainnet" ? "أموال حقيقية" : "محاكاة")
                                .font(.caption.bold()).padding(6)
                                .background(s.config.mode == "mainnet" ? Color.red.opacity(0.2) : Color.blue.opacity(0.2))
                                .clipShape(Capsule())
                            Spacer()
                            Text(s.paused ? "متوقف اليوم (حد الخسارة)" : s.enabled ? "يعمل" : "متوقف")
                                .foregroundStyle(s.enabled && !s.paused ? .green : .orange)
                        }
                        LabeledContent("الربح/الخسارة الكلي", value: s.totalPnlEur.eur)
                        LabeledContent("اليوم", value: s.dayPnlEur.eur)
                        LabeledContent("المتداول الحالي", value: api.label(s.activeTrader))
                        LabeledContent("خسائر متتالية", value: "\(s.consecutiveLosses) من \(s.config.maxConsecutiveLosses)")
                    }
                    Section {
                        Button(s.enabled ? "إيقاف البوت" : "تشغيل البوت") {
                            act { s.enabled ? try await api.stop() : try await api.start() }
                        }
                        .foregroundStyle(s.enabled ? .red : .green)
                        if !s.openPositions.isEmpty {
                            Button("بيع كل الصفقات المفتوحة", role: .destructive) { act { try await api.closeAll() } }
                        }
                    }
                    Section("الصفقات المفتوحة (\(s.openPositions.count)/\(s.config.maxOpenPositions))") {
                        if s.openPositions.isEmpty { Text("لا توجد صفقات مفتوحة").foregroundStyle(.secondary) }
                        ForEach(s.openPositions) { p in
                            VStack(alignment: .leading) {
                                Text(p.mint.short).font(.headline.monospaced())
                                Text("دخول \(String(format: "%.0f", p.costEur)) € • نسخ من \(api.label(p.trader))")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle("نسخ الصفقات")
            .refreshable { await load() }
            .task { while !Task.isCancelled { await load(); try? await Task.sleep(for: .seconds(10)) } }
            .disabled(busy)
        }
    }

    private func load() async {
        guard api.isConfigured else { return }
        if api.names.isEmpty { await api.loadNames() }
        do { state = try await api.state(); error = nil } catch { self.error = error.localizedDescription }
    }

    private func act(_ f: @escaping () async throws -> EngineState) {
        busy = true
        Task { defer { busy = false }
            do { state = try await f() } catch { self.error = error.localizedDescription }
        }
    }
}
