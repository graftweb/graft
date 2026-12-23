//! A Graft host in Tauri (docs/design/01 §10.2): the graft plugin serves the apps on graft://<key>/ and keeps their
//! storage on disk; the page (src/main.ts) installs two apps, checks them and reports here.

#[tauri::command]
fn report(app: tauri::AppHandle, json: String) {
    println!("GRAFT_TAURI_REPORT {json}");
    app.exit(0);
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_graft::init())
        .invoke_handler(tauri::generate_handler![report])
        .run(tauri::generate_context!())
        .expect("running the Tauri application");
}
