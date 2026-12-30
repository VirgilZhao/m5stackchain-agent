// swift-tools-version: 6.0
import PackageDescription

// StackChan Agent 菜单栏程序。
// - StackChanKit：协议解析、状态模型、socket 客户端、配置读写、服务管理（可单元测试，不依赖界面）。
// - StackChanAgent：SwiftUI 菜单栏程序本体。
let package = Package(
    name: "StackChanAgent",
    platforms: [.macOS(.v15)],
    products: [
        .library(name: "StackChanKit", targets: ["StackChanKit"]),
        .executable(name: "StackChanAgent", targets: ["StackChanAgent"]),
    ],
    targets: [
        .target(
            name: "StackChanKit",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .executableTarget(
            name: "StackChanAgent",
            dependencies: ["StackChanKit"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "StackChanKitTests",
            dependencies: ["StackChanKit"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
