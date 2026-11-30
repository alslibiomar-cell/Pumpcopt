import SwiftUI

struct HistoryView: View {
    @EnvironmentObject var api: API
    @State private var trades: [ClosedTrade] = []

    private func reason(_ r: String) -> String {
        ["trader_sold": "باع المتداول", "stop_loss": "وقف خسارة", "take_profit": "جني ربح", "manual": "يدوي"][r] ?? r
    }

    var body: some View {
        NavigationStack {
            List(trades) { t in
                HStack {
                    VStack(alignment: .leading) {
                        Text(t.mint.short).font(.body.monospaced())
                        Text("\(reason(t.reason)) • \(api.label(t.trader)) • \(Date(timeIntervalSince1970: t.closedAt / 1000).formatted(date: .abbreviated, time: .shortened))")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Text(t.pnlEur.eur).foregroundStyle(t.pnlEur >= 0 ? .green : .red).bold()
                }
            }
            .overlay { if trades.isEmpty { Text("لا توجد صفقات مغلقة بعد").foregroundStyle(.secondary) } }
            .navigationTitle("السجل")
            .task { await load() }
            .refreshable { await load() }
        }
    }

    private func load() async { if api.isConfigured { trades = (try? await api.history()) ?? [] } }
}
