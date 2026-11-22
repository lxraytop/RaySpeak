use std::path::PathBuf;

/// VS 可能不在系统盘（本机装在 F:），所以同时枚举常见安装位置。
fn msvc_tool_dirs(suffix: &[&str]) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for key in ["VSINSTALLDIR", "VCINSTALLDIR"] {
        if let Ok(value) = std::env::var(key) {
            let path = PathBuf::from(value);
            roots.push(path.join("VC").join("Tools").join("MSVC"));
            roots.push(path.join("Tools").join("MSVC"));
        }
    }
    for base in [
        "C:/Program Files (x86)/Microsoft Visual Studio",
        "C:/Program Files/Microsoft Visual Studio",
        "F:/Program Files (x86)/Microsoft Visual Studio",
        "F:/Program Files/Microsoft Visual Studio",
    ] {
        if let Ok(entries) = std::fs::read_dir(base) {
            for entry in entries.flatten() {
                roots.push(entry.path().join("BuildTools").join("VC").join("Tools").join("MSVC"));
            }
        }
    }
    let mut found = Vec::new();
    for root in roots {
        let Ok(versions) = std::fs::read_dir(&root) else {
            continue;
        };
        for version in versions.flatten() {
            let mut dir = version.path();
            for part in suffix {
                dir = dir.join(part);
            }
            if dir.is_dir() {
                found.push(dir);
            }
        }
    }
    found
}

/// 从 VS 安装目录与 Windows SDK 推出 C++ 标准库头文件路径。
/// 普通 cargo 构建不会先跑 vcvars64.bat，`INCLUDE` 为空时 cc 找不到 <cstdint>。
fn msvc_includes() -> Vec<PathBuf> {
    if std::env::var_os("INCLUDE").map(|value| !value.is_empty()).unwrap_or(false) {
        return Vec::new();
    }
    let mut includes = msvc_tool_dirs(&["include"]);
    let kits = PathBuf::from(
        std::env::var("ProgramFiles(x86)")
            .unwrap_or_else(|_| "C:/Program Files (x86)".to_string()),
    )
    .join("Windows Kits")
    .join("10")
    .join("Include");
    if let Ok(versions) = std::fs::read_dir(&kits) {
        let mut latest: Vec<PathBuf> = versions.flatten().map(|entry| entry.path()).collect();
        latest.sort();
        if let Some(root) = latest.last() {
            for part in ["ucrt", "shared", "um", "winrt"] {
                let dir = root.join(part);
                if dir.is_dir() {
                    includes.push(dir);
                }
            }
        }
    }
    includes
}

fn msvc_lib_dirs() -> Vec<PathBuf> {
    msvc_tool_dirs(&["lib", "x64"])
}

fn main() {
    // 远程共享房间只能拿到 rayshare 插件的采集命令；应用自身的命令面对
    // 远程 origin 仍然关闭（未启用 app ACL manifest）。
    let attributes = tauri_build::Attributes::new().plugin(
        "rayshare",
        tauri_build::InlinedPlugin::new()
            .commands(&[
                "capture_sources",
                "capture_start",
                "capture_frame",
                "capture_stats",
                "capture_stop",
                "audio_start",
                "audio_read",
                "audio_stop",
            ])
            .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");

    println!("cargo:rerun-if-changed=shim/volc_audio.cc");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=RAYSPEAK_VOLC_SDK");
    // SDK 目录本身不在仓库里：从「不存在」变成「存在」也要重新跑 build.rs。
    println!("cargo:rerun-if-changed=volc-sdk");
    println!("cargo:rustc-check-cfg=cfg(volc_sdk)");

    // 火山 veRTC SDK 不入库（约 66 MB）。缺少头文件/导入库时只编译 stub，
    // 运行期自动退回 WebView 采集；拿到 SDK 后（scripts/volc-fetch.mjs）重新构建即可启用。
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let sdk_root = std::env::var("RAYSPEAK_VOLC_SDK")
        .map(PathBuf::from)
        .unwrap_or_else(|_| manifest.join("volc-sdk"));
    let include = sdk_root.join("include");
    let lib_dir = sdk_root.join("lib").join("x64");
    let import_lib = lib_dir.join("VolcEngineRTC.lib");

    if include.join("bytertc_engine.h").exists() && import_lib.exists() {
        println!("cargo:rustc-cfg=volc_sdk");
        println!("cargo:rerun-if-changed={}", include.display());
        println!("cargo:rerun-if-changed={}", import_lib.display());
        cc::Build::new()
            .cpp(true)
            .file("shim/volc_audio.cc")
            .include(&include)
            .include(include.join("rtc"))
            .includes(msvc_includes())
            .define("WIN32", None)
            .define("_WIN32", None)
            .flag_if_supported("/EHsc")
            .flag_if_supported("/std:c++17")
            // 源文件是 UTF-8：默认按 GBK 解析时，中文注释会吞掉换行。
            .flag_if_supported("/utf-8")
            .flag_if_supported("/O2")
            .warnings(false)
            .compile("volc_audio_shim");
        println!("cargo:rustc-link-search=native={}", lib_dir.display());
        for dir in msvc_lib_dirs() {
            println!("cargo:rustc-link-search=native={}", dir.display());
        }
        println!("cargo:rustc-link-lib=dylib=VolcEngineRTC");
        // /DELAYLOAD 需要 delayimp 的辅助例程。
        println!("cargo:rustc-link-lib=static=delayimp");
        // 延迟加载：DLL 缺失时进程仍能启动，运行期探测失败后自动回退 WebView。
        println!("cargo:rustc-link-arg=/DELAYLOAD:VolcEngineRTC.dll");
        println!("cargo:rustc-link-arg-bins=/DELAYLOAD:VolcEngineRTC.dll");
    }
}
