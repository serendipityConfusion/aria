import Foundation
import NaturalLanguage

// This path never requests a model download. An unavailable language asset
// leaves the user with the existing lexical results.
struct MemoryInput: Decodable {
    let query: String
    let texts: [String]
}

private func segment(_ text: String) -> String {
    let tokenizer = NLTokenizer(unit: .word)
    tokenizer.setLanguage(.simplifiedChinese)
    tokenizer.string = text
    var result: [String] = []
    tokenizer.enumerateTokens(in: text.startIndex..<text.endIndex) { r, _ in
        result.append(String(text[r]))
        return true
    }
    return result.joined(separator: " ")
}

func memoryScores(_ data: Data) -> Data? {
    guard let input = try? JSONDecoder().decode(MemoryInput.self, from: data),
          !input.query.isEmpty, input.texts.count <= 2000,
          let model = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese),
          let query = model.vector(for: segment(input.query)) else { return nil }
    let norm = sqrt(query.reduce(0) { $0 + $1 * $1 })
    guard norm > 0 else { return nil }
    let scores = input.texts.map { text -> Double in
        autoreleasepool {
            guard let v = model.vector(for: segment(text)), v.count == query.count else { return 0 }
            let size = sqrt(v.reduce(0) { $0 + $1 * $1 })
            if size == 0 { return 0 }
            return zip(query, v).reduce(0) { $0 + $1.0 * $1.1 } / (norm * size)
        }
    }
    return try? JSONEncoder().encode(scores)
}

@_cdecl("aria_memory_scores")
public func ariaMemoryScores(_ input: UnsafePointer<CChar>?) -> UnsafeMutablePointer<CChar>? {
    guard let input else { return nil }
    return autoreleasepool {
        guard let encoded = memoryScores(Data(bytes: input, count: strlen(input))) else { return nil }
        return String(decoding: encoded, as: UTF8.self).withCString { strdup($0) }
    }
}
