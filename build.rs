fn main() {
    println!("cargo:rerun-if-changed=apps/desktop/app.js");
    println!("cargo:rerun-if-changed=apps/desktop/index.html");
    println!("cargo:rerun-if-changed=apps/desktop/app.css");
    let js = std::fs::read_to_string("apps/desktop/app.js").expect("desktop app.js missing");
    assert!(js.contains("Native UI derived from 93e034f22abe3fdc96f6b7d070821f3c465e91de"), "Native UI not prepared. Run node tools/prepare-native-ui.cjs before building.");
    assert!(!js.contains("createPFDemoLibrary"), "Demo adapter must not be embedded in a native build");
    tauri_build::build();
}
