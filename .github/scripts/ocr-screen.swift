// Prints the text Vision recognises in one PNG, one line per observation.
// Used by sim-validate.sh; its output is consumed by grep and never logged.
import Foundation
import ImageIO
import Vision

let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { exit(0) }
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
try? VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
for obs in req.results ?? [] {
    if let s = obs.topCandidates(1).first?.string { print(s) }
}
