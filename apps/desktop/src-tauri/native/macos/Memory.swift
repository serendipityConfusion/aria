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

// Shared by manual search and the offline evaluation batch. Only the latter
// can compare unsegmented queries; the native request format stays unchanged.
struct MemoryVector {
    private let values: [Double]
    private let norm: Double

    init?(_ model: NLEmbedding, _ text: String, segmentWords: Bool = true) {
        guard let vector = model.vector(for: segmentWords ? segment(text) : text) else { return nil }
        values = vector
        norm = sqrt(vector.reduce(0) { $0 + $1 * $1 })
        guard norm > 0 else { return nil }
    }

    func cosine(_ other: MemoryVector?) -> Double {
        guard let other, other.values.count == values.count else { return 0 }
        return zip(values, other.values).reduce(0) { $0 + $1.0 * $1.1 } / (norm * other.norm)
    }
}

func memoryScores(_ data: Data) -> Data? {
    guard let input = try? JSONDecoder().decode(MemoryInput.self, from: data),
          !input.query.isEmpty, input.texts.count <= 2000,
          let model = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese),
          let query = MemoryVector(model, input.query) else { return nil }
    let scores = input.texts.map { text -> Double in
        autoreleasepool { query.cosine(MemoryVector(model, text)) }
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
