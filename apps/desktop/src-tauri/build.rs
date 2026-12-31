use std::path::PathBuf;

fn main() {
    let manifest_dir = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR must be set"),
    );
    if let Some(repo_root) = manifest_dir
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
    {
        if let Some(root) = repo_root.to_str() {
            println!("cargo:rustc-env=HONEY_POTTER_REPO_ROOT={root}");
        }
    }
    tauri_build::build();
}
