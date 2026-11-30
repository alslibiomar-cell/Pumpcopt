import SwiftUI

struct TradersView: View {
    @EnvironmentObject var api: API
    @State private var traders: [TraderStats] = []
    @State private var state: EngineState?

    var body: some View {
        NavigationStack {
            List {
                Section("ترتيب المتداولين (يُعاد كل ساعة)") {
                    ForEach(Array((state?.ranking ?? []).enumerated()), id: \.offset) { i, w in
                        let st = traders.first { $0.wallet == w }
                        HStack {
                            Text("\(i + 1)").bold()
                            VStack(alignment: .leading) {
                                Text(api.label(w)).font(.headline)
                                Text(w.short).font(.caption.monospaced()).foregroundStyle(.secondary)
                                if let st {
                                    Text("فوز \(Int(st.winRate7d * 100))% • \(st.trades7d) صفقة • \(String(format: "%+.2f", st.realizedPnlSol7d)) SOL لكل 1 SOL")
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            if w == state?.activeTrader { Image(systemName: "star.fill").foregroundStyle(.yellow) }
                        }
                    }
                }
                Section("كل المحافظ المراقبة") {
                    ForEach(traders) { t in
                        LabeledContent(api.label(t.wallet), value: "\(String(format: "%+.2f", t.realizedPnlSol7d)) • \(Int(t.winRate7d * 100))%")
                    }
                }
            }
            .navigationTitle("المتداولون")
            .task { await load() }
            .refreshable { await load() }
        }
    }

    private func load() async {
        guard api.isConfigured else { return }
        await api.loadNames()
        async let a = api.traders(); async let b = api.state()
        traders = (try? await a) ?? []; state = try? await b
    }
}
