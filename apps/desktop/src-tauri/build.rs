use std::{env, path::PathBuf, process::Command};

fn swiftc() -> Command {
    let mut cmd = Command::new("xcrun");
    cmd.args(["--sdk", "macosx", "swiftc"]);
    cmd
}

fn build_swift() {
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("Unsupported macOS target: {other}"),
    };
    // Tauri can request an Intel deployment target older than arm64 macOS.
    let min = env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| "10.14.4".into());
    let min = if arch == "arm64" && min.starts_with("10.") {
        "11.0"
    } else {
        &min
    };
    let target = format!("{arch}-apple-macosx{min}");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let info = swiftc()
        .args(["-target", &target, "-print-target-info"])
        .output()
        .expect("Install Xcode Command Line Tools");
    assert!(
        info.status.success(),
        "swiftc: {}",
        String::from_utf8_lossy(&info.stderr)
    );
    let info: serde_json::Value = serde_json::from_slice(&info.stdout).unwrap();

    let mut cmd = swiftc();
    cmd.args([
        "-swift-version",
        "6",
        "-target",
        &target,
        "-parse-as-library",
        "-emit-library",
        "-static",
        "-module-name",
        "AriaNative",
        "-whole-module-optimization",
    ]);
    if env::var("PROFILE").unwrap() == "release" {
        cmd.arg("-O");
    }
    let status = cmd
        .args([
            "native/macos/Bridge.swift",
            "native/macos/Memory.swift",
            "native/macos/Calendar/CalendarModels.swift",
            "native/macos/Calendar/CalendarPermission.swift",
            "native/macos/Calendar/CalendarService.swift",
            "native/macos/Calendar/EventKitBackend.swift",
        ])
        .arg("-o")
        .arg(out.join("libaria_native.a"))
        .status()
        .expect("Unable to start swiftc");
    assert!(
        status.success(),
        "Failed to compile the Swift calendar bridge"
    );

    // Use the active developer toolchain's compatibility archives and system Swift runtime.
    for path in info["paths"]["runtimeLibraryPaths"].as_array().unwrap() {
        println!("cargo:rustc-link-search=native={}", path.as_str().unwrap());
    }
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=aria_native");
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
}

fn main() {
    println!("cargo:rerun-if-changed=native/macos/Bridge.swift");
    println!("cargo:rerun-if-changed=native/macos/Memory.swift");
    println!("cargo:rustc-link-lib=framework=NaturalLanguage");
    println!("cargo:rerun-if-changed=native/macos/Calendar");
    println!("cargo:rerun-if-changed=Info.plist");
    println!("cargo:rerun-if-changed=Entitlements.plist");
    for variable in ["DEVELOPER_DIR", "SDKROOT", "MACOSX_DEPLOYMENT_TARGET"] {
        println!("cargo:rerun-if-env-changed={variable}");
    }
    build_swift();
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=EventKit");
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "share_web",
            "open_migration",
            "import_draft",
            "assistant_request",
            "chat_target",
            "set_window_appearance",
            "show_device",
            "show_chat",
            "show_models",
            "show_workspace",
            "status",
            "revoke_model_origin",
            "pair",
            "cancel_pair",
            "open_web",
            "choose",
            "unbind",
            "disconnect",
            "model_http",
            "cancel_model_http",
        ]),
    ))
    .expect("Failed to build Tauri metadata");
}
