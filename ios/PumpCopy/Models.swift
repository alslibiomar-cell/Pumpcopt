import Foundation

struct EngineConfig: Codable {
    var entryEur: Double
    var maxConsecutiveLosses: Int
    var stopLossPct: Double
    var takeProfitPct: Double?
    var maxOpenPositions: Int
    var dailyLossLimitEur: Double
    var mode: String
}

struct Position: Codable, Identifiable {
    let id: Int
    let mint: String
    let trader: String
    let tokens: Double
    let costSol: Double
    let costEur: Double
    let entryPriceSol: Double
    let openedAt: Double
}

struct ClosedTrade: Codable, Identifiable {
    let id: Int
    let mint: String
    let trader: String
    let costEur: Double
    let pnlSol: Double
    let pnlEur: Double
    let closedAt: Double
    let reason: String
}

struct EngineState: Codable {
    let activeTrader: String?
    let ranking: [String]
    let consecutiveLosses: Int
    let openPositions: [Position]
    let dayPnlEur: Double
    let paused: Bool
    let enabled: Bool
    let config: EngineConfig
    let totalPnlEur: Double
}

struct TraderStats: Codable, Identifiable {
    var id: String { wallet }
    let wallet: String
    let realizedPnlSol7d: Double
    let trades7d: Int
    let winRate7d: Double
}

struct BotWallet: Codable {
    let address: String
    let owner: String?
    let mode: String
    let balanceSol: Double
    let solEur: Double
}

extension String {
    var short: String { count > 10 ? "\(prefix(4))…\(suffix(4))" : self }
}

extension Double {
    var eur: String { String(format: "%@%.2f €", self >= 0 ? "+" : "", self) }
}
