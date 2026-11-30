import Foundation
import UIKit
import TweetNacl

/// Phantom deeplink "connect": we only learn the user's public address.
/// No seed phrase or private key is ever requested. Phantom asks the user to approve.
/// Docs: https://docs.phantom.com/phantom-deeplinks/provider-methods/connect
@MainActor
final class Phantom: ObservableObject {
    @Published var ownerAddress: String? = UserDefaults.standard.string(forKey: "phantomAddress")
    @Published var lastError: String?

    private var dappPublicKey = Data()
    private var dappSecretKey = Data()
    private let redirect = "pumpcopy://phantom-connected"

    func connect() {
        guard let kp = try? NaclBox.keyPair() else { lastError = "تعذر إنشاء مفتاح الاتصال"; return }
        dappPublicKey = kp.publicKey; dappSecretKey = kp.secretKey
        var c = URLComponents(string: "https://phantom.app/ul/v1/connect")!
        c.queryItems = [
            .init(name: "app_url", value: "https://github.com"),
            .init(name: "dapp_encryption_public_key", value: Base58.encode(dappPublicKey)),
            .init(name: "redirect_link", value: redirect),
            .init(name: "cluster", value: "mainnet-beta"),
        ]
        UIApplication.shared.open(c.url!)
    }

    /// Called from .onOpenURL when Phantom redirects back.
    func handle(_ url: URL) {
        guard url.absoluteString.hasPrefix(redirect) else { return }
        let q = Dictionary(uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        if let err = q["errorMessage"] { lastError = err; return }
        guard let pk = q["phantom_encryption_public_key"].flatMap(Base58.decode),
              let nonce = q["nonce"].flatMap(Base58.decode),
              let box = q["data"].flatMap(Base58.decode),
              let shared = try? NaclBox.before(publicKey: pk, secretKey: dappSecretKey),
              let plain = try? NaclSecretBox.open(box: box, nonce: nonce, key: shared),
              let json = try? JSONSerialization.jsonObject(with: plain) as? [String: Any],
              let address = json["public_key"] as? String
        else { lastError = "فشل قراءة رد Phantom"; return }
        ownerAddress = address
        UserDefaults.standard.set(address, forKey: "phantomAddress")
        dappSecretKey = Data()
    }

    /// Opens Phantom with a prefilled Solana Pay transfer to the bot wallet. The user approves in Phantom.
    static func fund(botAddress: String, amountSol: Double) -> Bool {
        let s = String(format: "solana:%@?amount=%.4f&label=PumpCopy&message=%@", botAddress, amountSol,
                       "تمويل محفظة البوت".addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? "")
        guard let url = URL(string: s), UIApplication.shared.canOpenURL(url) else { return false }
        UIApplication.shared.open(url)
        return true
    }
}
