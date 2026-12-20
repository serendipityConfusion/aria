import Foundation

@main
enum Score {
    static func main() {
        while let line = readLine() {
            guard let scores = memoryScores(Data(line.utf8)) else {
                FileHandle.standardError.write(Data("macOS 中文句向量模型不可用，可用 --lexical 只跑词法基线。\n".utf8))
                exit(1)
            }
            print(String(decoding: scores, as: UTF8.self))
        }
    }
}
