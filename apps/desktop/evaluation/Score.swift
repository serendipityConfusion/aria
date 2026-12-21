import Foundation
import NaturalLanguage

@main
enum Score {
    struct Batch: Decodable {
        let texts: [String]
        let queries: [String]
        let raw: Bool
    }

    static func main() {
        guard let model = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese) else {
            FileHandle.standardError.write(Data("macOS 中文句向量模型不可用，可用 --lexical 只跑词法基线。\n".utf8))
            exit(1)
        }
        guard let batch = try? JSONDecoder().decode(Batch.self, from: FileHandle.standardInput.readDataToEndOfFile()),
              batch.texts.count <= 2000 else { exit(1) }

        print(model.revision)
        let items = batch.texts.map { text in autoreleasepool { MemoryVector(model, text) } }
        for query in batch.queries {
            autoreleasepool {
                guard let vector = MemoryVector(model, query, segmentWords: !batch.raw) else { exit(1) }
                let scores = items.map { vector.cosine($0) }
                guard let data = try? JSONEncoder().encode(scores) else { exit(1) }
                print(String(decoding: data, as: UTF8.self))
            }
        }
    }
}
