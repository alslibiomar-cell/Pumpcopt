import SwiftUI

struct WalletView: View {
    @EnvironmentObject var api: API
    @EnvironmentObject var phantom: Phantom
    @State private var wallet: BotWallet?
    @State private var fundEur: Double = 200
    @State private var message: String?
    @State private var confirmWithdraw = false

    var body: some View {
        NavigationStack {
            Form {
                Section("محفظة Phantom الخاصة بك") {
                    if let a = phantom.ownerAddress {
                        LabeledContent("العنوان", value: a.short)
                        if let owner = wallet?.owner, owner != a {
                            Text("تنبيه: عنوان السحب في الخادم مختلف عن محفظتك في Phantom").foregroundStyle(.red).font(.caption)
                        }
                    }
                    Button(phantom.ownerAddress == nil ? "ربط Phantom" : "إعادة الربط") { phantom.connect() }
                    if let e = phantom.lastError { Text(e).foregroundStyle(.red).font(.caption) }
                    Text("نطلب فقط عنوانك العام. لن نطلب أبداً عبارة الاسترداد.").font(.caption).foregroundStyle(.secondary)
                }
                if let w = wallet {
                    Section("محفظة البوت (منفصلة)") {
                        LabeledContent("العنوان", value: w.address.short)
                        LabeledContent("الرصيد", value: String(format: "%.4f SOL ≈ %.2f €", w.balanceSol, w.balanceSol * w.solEur))
                        Button("نسخ العنوان") { UIPasteboard.general.string = w.address; message = "تم النسخ" }
                    }
                    Section("تمويل من Phantom") {
                        Stepper("\(Int(fundEur)) €", value: $fundEur, in: 50...1000, step: 50)
                        Text(String(format: "≈ %.4f SOL", fundEur / w.solEur)).foregroundStyle(.secondary)
                        Button("فتح Phantom للتحويل") {
                            if !Phantom.fund(botAddress: w.address, amountSol: fundEur / w.solEur) {
                                UIPasteboard.general.string = w.address
                                message = "تم نسخ عنوان البوت. افتح Phantom وأرسل المبلغ يدوياً."
                            }
                        }
                        Text("ضع فقط مبلغاً تقبل خسارته بالكامل.").font(.caption).foregroundStyle(.orange)
                    }
                    Section("سحب") {
                        Button("سحب كل الرصيد إلى Phantom", role: .destructive) { confirmWithdraw = true }
                            .disabled(w.owner == nil)
                        if w.owner == nil { Text("حدد OWNER_WALLET في الخادم أولاً").font(.caption) }
                    }
                }
                if let message { Text(message) }
            }
            .navigationTitle("المحفظة")
            .task { await load() }
            .refreshable { await load() }
            .confirmationDialog("سحب كل الرصيد إلى \(wallet?.owner?.short ?? "")؟", isPresented: $confirmWithdraw, titleVisibility: .visible) {
                Button("تأكيد السحب", role: .destructive) {
                    Task {
                        do { let r = try await api.withdrawAll(); message = "تم: \(r["signature"]?.short ?? "")"; await load() }
                        catch { message = error.localizedDescription }
                    }
                }
            }
        }
    }

    private func load() async {
        guard api.isConfigured else { return }
        do { wallet = try await api.wallet() } catch { message = error.localizedDescription }
    }
}
