// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "FascicleViewer",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "FascicleViewer"),
        .testTarget(name: "FascicleViewerTests", dependencies: ["FascicleViewer"]),
    ]
)
