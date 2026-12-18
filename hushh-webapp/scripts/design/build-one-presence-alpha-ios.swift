#!/usr/bin/env swift
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hushh
//
// Encodes each white-background H.264 clip in public/one-presence/video/*.mp4
// into an Apple-native HEVC-with-Alpha (.mov) clip in
// public/one-presence/video/alpha/*.mov using VideoToolbox hardware encoding.
//
// Why this exists: iOS WKWebView and Safari composite hardware-decoded <video>
// planes outside the CSS SVG filter pipeline, so `filter: url(#one-presence-white-key)`
// is ignored on iOS and reveals a solid white square behind the mascot.
// HEVC with Alpha (kCMVideoCodecType_HEVCWithAlpha) is natively hardware-decoded
// with true CoreAnimation transparency on iOS 13+ and macOS Safari at 0% CPU.

import AVFoundation
import CoreGraphics
import CoreVideo
import Foundation
import VideoToolbox

let clipNames = [
    "idle",
    "connecting",
    "thinking",
    "working",
    "answering",
    "waiting",
    "milestone",
]

let targetSize = 512

func encodeAlphaClip(inputURL: URL, outputURL: URL) throws {
    if FileManager.default.fileExists(atPath: outputURL.path) {
        try FileManager.default.removeItem(at: outputURL)
    }

    let asset = AVURLAsset(url: inputURL)
    let semTracks = DispatchSemaphore(value: 0)
    var videoTrack: AVAssetTrack?
    asset.loadTracks(withMediaType: .video) { tracks, _ in
        videoTrack = tracks?.first
        semTracks.signal()
    }
    semTracks.wait()

    guard let track = videoTrack else {
        throw NSError(domain: "OnePresenceAlpha", code: 1, userInfo: [NSLocalizedDescriptionKey: "No video track in \(inputURL.lastPathComponent)"])
    }

    let reader = try AVAssetReader(asset: asset)
    let readerSettings: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    ]
    let readerOutput = AVAssetReaderTrackOutput(track: track, outputSettings: readerSettings)
    readerOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(readerOutput) else {
        throw NSError(domain: "OnePresenceAlpha", code: 2, userInfo: [NSLocalizedDescriptionKey: "Cannot add reader output"])
    }
    reader.add(readerOutput)

    let writer = try AVAssetWriter(outputURL: outputURL, fileType: .mov)
    writer.shouldOptimizeForNetworkUse = true

    let compressionProps: [String: Any] = [
        kVTCompressionPropertyKey_TargetQualityForAlpha as String: 0.95,
        kVTCompressionPropertyKey_AlphaChannelMode as String: kVTAlphaChannelMode_StraightAlpha,
        AVVideoAverageBitRateKey: 900_000,
        AVVideoMaxKeyFrameIntervalKey: 60,
    ]
    let writerSettings: [String: Any] = [
        AVVideoCodecKey: AVVideoCodecType.hevcWithAlpha,
        AVVideoWidthKey: targetSize,
        AVVideoHeightKey: targetSize,
        AVVideoColorPropertiesKey: [
            AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
            AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
            AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
        ],
        AVVideoCompressionPropertiesKey: compressionProps,
    ]
    let writerInput = AVAssetWriterInput(mediaType: .video, outputSettings: writerSettings)
    writerInput.expectsMediaDataInRealTime = false

    let adaptorAttrs: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: targetSize,
        kCVPixelBufferHeightKey as String: targetSize,
    ]
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
        assetWriterInput: writerInput,
        sourcePixelBufferAttributes: adaptorAttrs
    )

    guard writer.canAdd(writerInput) else {
        throw NSError(domain: "OnePresenceAlpha", code: 3, userInfo: [NSLocalizedDescriptionKey: "Cannot add writer input"])
    }
    writer.add(writerInput)

    guard reader.startReading() else {
        throw reader.error ?? NSError(domain: "OnePresenceAlpha", code: 4, userInfo: [NSLocalizedDescriptionKey: "Reader failed to start"])
    }
    guard writer.startWriting() else {
        throw writer.error ?? NSError(domain: "OnePresenceAlpha", code: 5, userInfo: [NSLocalizedDescriptionKey: "Writer failed to start"])
    }
    writer.startSession(atSourceTime: .zero)

    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
    var scaledBytes = [UInt8](repeating: 0, count: targetSize * targetSize * 4)

    var frameCount = 0
    while let sampleBuffer = readerOutput.copyNextSampleBuffer() {
        guard let srcBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { continue }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)

        CVPixelBufferLockBaseAddress(srcBuffer, .readOnly)
        let srcW = CVPixelBufferGetWidth(srcBuffer)
        let srcH = CVPixelBufferGetHeight(srcBuffer)
        let srcStride = CVPixelBufferGetBytesPerRow(srcBuffer)
        let srcPtr = CVPixelBufferGetBaseAddress(srcBuffer)!

        guard let srcCtx = CGContext(
            data: srcPtr,
            width: srcW,
            height: srcH,
            bitsPerComponent: 8,
            bytesPerRow: srcStride,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ), let cgImage = srcCtx.makeImage() else {
            CVPixelBufferUnlockBaseAddress(srcBuffer, .readOnly)
            continue
        }
        CVPixelBufferUnlockBaseAddress(srcBuffer, .readOnly)

        scaledBytes.withUnsafeMutableBytes { rawBuf in
            guard let dstCtx = CGContext(
                data: rawBuf.baseAddress,
                width: targetSize,
                height: targetSize,
                bitsPerComponent: 8,
                bytesPerRow: targetSize * 4,
                space: colorSpace,
                bitmapInfo: bitmapInfo
            ) else { return }
            dstCtx.interpolationQuality = .high
            dstCtx.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetSize, height: targetSize))
        }

        while !writerInput.isReadyForMoreMediaData {
            Thread.sleep(forTimeInterval: 0.005)
        }

        var outBufferOpt: CVPixelBuffer?
        guard let pool = adaptor.pixelBufferPool,
              CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &outBufferOpt) == kCVReturnSuccess,
              let outBuffer = outBufferOpt else {
            throw NSError(domain: "OnePresenceAlpha", code: 6, userInfo: [NSLocalizedDescriptionKey: "Failed to allocate output pixel buffer"])
        }

        CVPixelBufferLockBaseAddress(outBuffer, [])
        let dstStride = CVPixelBufferGetBytesPerRow(outBuffer)
        let dstBase = CVPixelBufferGetBaseAddress(outBuffer)!.assumingMemoryBound(to: UInt8.self)

        // Key flat white background using the exact same curve as OnePresenceAvatar
        // (alpha ramps 1 -> 0 as darkest channel rises 0.965 -> 0.992), and
        // decontaminate white fringe on semi-transparent silhouette pixels so
        // dark-mode rendering has zero white halo.
        for y in 0..<targetSize {
            let srcRow = y * targetSize * 4
            let dstRow = y * dstStride
            for x in 0..<targetSize {
                let si = srcRow + x * 4
                let di = dstRow + x * 4
                let b = Float(scaledBytes[si]) / 255.0
                let g = Float(scaledBytes[si + 1]) / 255.0
                let r = Float(scaledBytes[si + 2]) / 255.0
                let darkest = min(r, min(g, b))
                let rawA = -37.04 * darkest + 36.74
                let a = max(0.0, min(1.0, rawA))

                if a <= 0.02 {
                    dstBase[di] = 0
                    dstBase[di + 1] = 0
                    dstBase[di + 2] = 0
                    dstBase[di + 3] = 0
                } else if a >= 0.995 {
                    dstBase[di] = scaledBytes[si]
                    dstBase[di + 1] = scaledBytes[si + 1]
                    dstBase[di + 2] = scaledBytes[si + 2]
                    dstBase[di + 3] = 255
                } else {
                    // Unblend white matte: C_obs = a * C_fg + (1 - a) * 1.0
                    let invA = 1.0 / a
                    let fgB = max(0.0, min(1.0, (b - (1.0 - a)) * invA))
                    let fgG = max(0.0, min(1.0, (g - (1.0 - a)) * invA))
                    let fgR = max(0.0, min(1.0, (r - (1.0 - a)) * invA))
                    dstBase[di] = UInt8((fgB * 255.0).rounded())
                    dstBase[di + 1] = UInt8((fgG * 255.0).rounded())
                    dstBase[di + 2] = UInt8((fgR * 255.0).rounded())
                    dstBase[di + 3] = UInt8((a * 255.0).rounded())
                }
            }
        }
        CVPixelBufferUnlockBaseAddress(outBuffer, [])

        if !adaptor.append(outBuffer, withPresentationTime: pts) {
            throw writer.error ?? NSError(domain: "OnePresenceAlpha", code: 7, userInfo: [NSLocalizedDescriptionKey: "Failed appending frame \(frameCount)"])
        }
        frameCount += 1
    }

    writerInput.markAsFinished()
    let finishSem = DispatchSemaphore(value: 0)
    writer.finishWriting { finishSem.signal() }
    finishSem.wait()

    if writer.status != .completed {
        throw writer.error ?? NSError(domain: "OnePresenceAlpha", code: 8, userInfo: [NSLocalizedDescriptionKey: "Writer finished with status \(writer.status.rawValue)"])
    }

    // Clean up any Apple AVAssetWriter fast-start sandbox staging sibling files.
    let parentDir = outputURL.deletingLastPathComponent()
    let prefix = outputURL.lastPathComponent + ".sb-"
    if let siblings = try? FileManager.default.contentsOfDirectory(atPath: parentDir.path) {
        for name in siblings where name.hasPrefix(prefix) {
            try? FileManager.default.removeItem(at: parentDir.appendingPathComponent(name))
        }
    }

    let sizeBytes = (try? FileManager.default.attributesOfItem(atPath: outputURL.path)[.size] as? Int) ?? 0
    print("\(outputURL.lastPathComponent)  \(frameCount) frames  \(sizeBytes) bytes")
}

let videoDir: URL
if CommandLine.arguments.count >= 2 && !CommandLine.arguments[1].isEmpty {
    videoDir = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
} else {
    let cwdCandidate = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        .appendingPathComponent("public/one-presence/video")
    if FileManager.default.fileExists(atPath: cwdCandidate.path) {
        videoDir = cwdCandidate
    } else {
        let scriptURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        videoDir = scriptURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("public/one-presence/video")
    }
}
let alphaDir = videoDir.appendingPathComponent("alpha")

try FileManager.default.createDirectory(at: alphaDir, withIntermediateDirectories: true)

for name in clipNames {
    let input = videoDir.appendingPathComponent("\(name).mp4")
    let output = alphaDir.appendingPathComponent("\(name).mov")
    try encodeAlphaClip(inputURL: input, outputURL: output)
}
print("ALL_ALPHA_MOV_ENCODED")
