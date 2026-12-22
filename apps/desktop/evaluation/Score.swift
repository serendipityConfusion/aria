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
        let benchmark = CommandLine.arguments.contains("--benchmark")
        let start = ProcessInfo.processInfo.systemUptime
        guard let model = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese) else {
            FileHandle.standardError.write(Data("macOS 中文句向量模型不可用，可用 --lexical 只跑词法基线。\n".utf8))
            exit(1)
        }
        guard let batch = try? JSONDecoder().decode(Batch.self, from: FileHandle.standardInput.readDataToEndOfFile()),
              batch.texts.count <= 2000 else { exit(1) }

        print(model.revision)
        let items = batch.texts.map { text in autoreleasepool { MemoryVector(model, text) } }
        if benchmark {
            guard !items.contains(where: { $0 == nil }), !batch.queries.isEmpty else { exit(1) }
            func score(_ text: String) -> [Double] {
                guard let v = MemoryVector(model, text, segmentWords: !batch.raw) else { exit(1) }
                return items.map { v.cosine($0) }
            }
            var scores = [score(batch.queries[0])]
            let cold = (ProcessInfo.processInfo.systemUptime - start) * 1000
            for text in batch.queries.dropFirst() {
                scores.append(autoreleasepool { score(text) })
            }
            var samples = [Double]()
            for i in 0..<100 {
                let index = i % batch.queries.count
                let before = ProcessInfo.processInfo.systemUptime
                let result = autoreleasepool { score(batch.queries[index]) }
                samples.append((ProcessInfo.processInfo.systemUptime - before) * 1000)
                guard result == scores[index] else { exit(1) }
            }
            var usage = rusage()
            getrusage(RUSAGE_SELF, &usage)
            let report: [String: Any] = [
                "dimension": model.dimension, "scores": scores, "warmP95Ms": samples.sorted()[94],
                "peakBytes": usage.ru_maxrss, "coldMs": cold
            ]
            guard let data = try? JSONSerialization.data(withJSONObject: report) else { exit(1) }
            print(String(decoding: data, as: UTF8.self))
            return
        }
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
