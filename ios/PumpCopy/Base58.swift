import Foundation

enum Base58 {
    private static let alphabet = Array("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz")
    private static let index: [Character: Int] = Dictionary(uniqueKeysWithValues: alphabet.enumerated().map { ($1, $0) })

    static func encode(_ data: Data) -> String {
        var bytes = [UInt8](data)
        let zeros = bytes.prefix { $0 == 0 }.count
        var out: [Character] = []
        var start = zeros
        while start < bytes.count {
            var rem = 0
            for i in start..<bytes.count {
                let v = rem * 256 + Int(bytes[i])
                bytes[i] = UInt8(v / 58); rem = v % 58
            }
            out.append(alphabet[rem])
            while start < bytes.count && bytes[start] == 0 { start += 1 }
        }
        return String(repeating: "1", count: zeros) + String(out.reversed())
    }

    static func decode(_ s: String) -> Data? {
        var bytes: [UInt8] = []
        for c in s {
            guard var carry = index[c] else { return nil }
            for i in 0..<bytes.count {
                let v = Int(bytes[i]) * 58 + carry
                bytes[i] = UInt8(v & 0xff); carry = v >> 8
            }
            while carry > 0 { bytes.append(UInt8(carry & 0xff)); carry >>= 8 }
        }
        let zeros = s.prefix { $0 == "1" }.count
        return Data(repeating: 0, count: zeros) + Data(bytes.reversed())
    }
}
