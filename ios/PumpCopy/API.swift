import Foundation

struct APIError: LocalizedError { let message: String; var errorDescription: String? { message } }

/// Talks to the copy-trading server. The server holds the bot wallet; the phone never holds keys.
@MainActor
final class API: ObservableObject {
    @Published var baseURL: String = Keychain.get("baseURL") ?? ""
    @Published var token: String = Keychain.get("token") ?? ""

    /// Trader display names from the server's candidates.json (wallet -> name).
    @Published var names: [String: String] = [:]

    func label(_ wallet: String?) -> String {
        guard let w = wallet else { return "—" }
        return names[w] ?? w.short
    }

    func loadNames() async {
        if let n: [String: String] = try? await request("GET", "/api/names") { names = n }
    }

    var isConfigured: Bool { !baseURL.isEmpty && !token.isEmpty }

    func save() {
        Keychain.set(baseURL.trimmingCharacters(in: .whitespaces), for: "baseURL")
        Keychain.set(token.trimmingCharacters(in: .whitespaces), for: "token")
    }

    private func request<T: Decodable>(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> T {
        guard let url = URL(string: baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/ ")) + path) else {
            throw APIError(message: "عنوان الخادم غير صحيح")
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 30
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else {
            let msg = (try? JSONDecoder().decode([String: String].self, from: data))?["error"] ?? "HTTP \(code)"
            throw APIError(message: msg)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    func state() async throws -> EngineState { try await request("GET", "/api/state") }
    func history() async throws -> [ClosedTrade] { try await request("GET", "/api/history") }
    func traders() async throws -> [TraderStats] { try await request("GET", "/api/traders") }
    func wallet() async throws -> BotWallet { try await request("GET", "/api/wallet") }
    func start() async throws -> EngineState { try await request("POST", "/api/start", body: [:]) }
    func stop() async throws -> EngineState { try await request("POST", "/api/stop", body: [:]) }
    func closeAll() async throws -> EngineState { try await request("POST", "/api/close-all", body: [:]) }
    func updateConfig(_ patch: [String: Any]) async throws -> EngineState { try await request("POST", "/api/config", body: patch) }
    func withdrawAll() async throws -> [String: String] { try await request("POST", "/api/withdraw", body: ["all": true]) }
}
