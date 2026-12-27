//! Graft for Tauri (docs/design/01 §10.2): the graft:// protocol serves each app's package on an origin of its own
//! (graft://<key>/ on macOS and Linux), without a service worker, and the storage backend keeps file contents on disk.
//! The JavaScript side is @graftweb/host-tauri: tauriRuntime() and tauriBackend().
//!
//! tauri::Builder::default().plugin(tauri_plugin_graft::init())
//! and the capability "graft:default" for the host's window.

mod error;
mod inject;
mod protocol;
mod routes;
mod store;

pub use error::{Error, Result};
pub use protocol::Binding;
pub use routes::{resolve_route, CompiledRoutes, RouteResult};

use protocol::Bindings;
use std::borrow::Cow;
use store::Store;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime, State};

struct Graft {
    store: Store,
    bindings: Bindings,
}

/// A command's bytes. Android has no raw IPC bodies: Tauri sends a Uint8Array there as a JSON array of numbers.
fn raw<'a>(r: &'a Request<'_>) -> Result<Cow<'a, [u8]>> {
    match r.body() {
        InvokeBody::Raw(b) => Ok(Cow::Borrowed(b)),
        InvokeBody::Json(v) => bytes_of_json(v).map(Cow::Owned).ok_or_else(|| Error::invalid("expected bytes")),
    }
}
fn bytes_of_json(v: &serde_json::Value) -> Option<Vec<u8>> {
    v.as_array()?.iter().map(|n| n.as_u64().and_then(|n| u8::try_from(n).ok())).collect()
}
fn header<'a>(r: &'a Request<'_>, name: &str) -> Result<&'a str> {
    r.headers().get(name).and_then(|v| v.to_str().ok()).ok_or_else(|| Error::invalid(format!("missing header {name}")))
}

#[tauri::command]
fn pkg_have(g: State<'_, Graft>, hashes: Vec<String>) -> Result<Vec<bool>> {
    g.store.pkg_have(&hashes)
}
#[tauri::command]
fn pkg_put(g: State<'_, Graft>, request: Request<'_>) -> Result<bool> {
    g.store.pkg_put(header(&request, "x-graft-sha256")?, &raw(&request)?)
}
#[tauri::command]
fn pkg_bind(g: State<'_, Graft>, key: String, binding: Binding) -> Result<()> {
    if !protocol::valid_key(&key) {
        return Err(Error::invalid(format!("{key:?} is not an origin key")));
    }
    let missing: Vec<String> = binding.files.values().map(|f| f.h.clone()).collect();
    if g.store.pkg_have(&missing)?.iter().any(|h| !h) {
        return Err(Error::not_found("a file of the package is not in the package store"));
    }
    g.bindings.bind(key, binding);
    Ok(())
}

#[tauri::command]
fn obj_create(g: State<'_, Graft>, id: String) -> Result<u32> {
    g.store.obj_create(&id)
}
#[tauri::command]
fn obj_append(g: State<'_, Graft>, request: Request<'_>) -> Result<()> {
    let h: u32 = header(&request, "x-graft-handle")?.parse().map_err(|_| Error::invalid("bad handle"))?;
    g.store.obj_append(h, &raw(&request)?)
}
#[tauri::command]
fn obj_commit(g: State<'_, Graft>, handle: u32) -> Result<u64> {
    g.store.obj_commit(handle)
}
#[tauri::command]
fn obj_abort(g: State<'_, Graft>, handle: u32) -> Result<()> {
    g.store.obj_abort(handle)
}
#[tauri::command]
fn obj_size(g: State<'_, Graft>, id: String) -> Result<u64> {
    g.store.obj_size(&id)
}
#[tauri::command]
fn obj_read(g: State<'_, Graft>, id: String, offset: u64, length: u64) -> Result<Response> {
    Ok(Response::new(g.store.obj_read(&id, offset, length)?))
}
#[tauri::command]
fn obj_remove(g: State<'_, Graft>, id: String) -> Result<()> {
    g.store.obj_remove(&id)
}
#[tauri::command]
fn obj_list(g: State<'_, Graft>) -> Result<Vec<String>> {
    g.store.obj_list()
}
#[tauri::command]
fn obj_open(g: State<'_, Graft>, id: String, write: bool) -> Result<u32> {
    g.store.obj_open(&id, write)
}
#[tauri::command]
fn file_size(g: State<'_, Graft>, handle: u32) -> Result<u64> {
    g.store.file_size(handle)
}
#[tauri::command]
fn file_read(g: State<'_, Graft>, handle: u32, offset: u64, length: u64) -> Result<Response> {
    Ok(Response::new(g.store.file_read(handle, offset, length)?))
}
#[tauri::command]
fn file_write(g: State<'_, Graft>, request: Request<'_>) -> Result<u64> {
    let h: u32 = header(&request, "x-graft-handle")?.parse().map_err(|_| Error::invalid("bad handle"))?;
    let off: u64 = header(&request, "x-graft-offset")?.parse().map_err(|_| Error::invalid("bad offset"))?;
    g.store.file_write(h, off, &raw(&request)?)
}
#[tauri::command]
fn file_truncate(g: State<'_, Graft>, handle: u32, size: u64) -> Result<()> {
    g.store.file_truncate(handle, size)
}
#[tauri::command]
fn file_flush(g: State<'_, Graft>, handle: u32) -> Result<()> {
    g.store.file_flush(handle)
}
#[tauri::command]
fn file_close(g: State<'_, Graft>, handle: u32) -> Result<()> {
    g.store.file_close(handle)
}
#[tauri::command]
fn estimate(g: State<'_, Graft>) -> Result<serde_json::Value> {
    Ok(serde_json::json!({ "usage": g.store.usage(), "persisted": true }))
}

/// The plugin: the graft:// protocol, its package store and the storage backend's object store under <app data>/graft/.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("graft")
        .invoke_handler(tauri::generate_handler![
            pkg_have, pkg_put, pkg_bind, obj_create, obj_append, obj_commit, obj_abort, obj_size, obj_read, obj_remove, obj_list,
            obj_open, file_size, file_read, file_write, file_truncate, file_flush, file_close, estimate
        ])
        .register_uri_scheme_protocol("graft", |ctx, req| {
            let app = ctx.app_handle();
            let g = app.state::<Graft>();
            let resolver = app.asset_resolver();
            let sdk = |path: &str| resolver.get(path.to_string()).map(|a| (a.bytes, a.mime_type));
            protocol::serve(&g.store, &g.bindings, &sdk, req)
        })
        .setup(|app, _api| {
            let root = app.path().app_data_dir()?.join("graft");
            app.manage(Graft { store: Store::new(root).map_err(|e| e.to_string())?, bindings: Bindings::default() });
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::bytes_of_json;
    use serde_json::json;

    #[test]
    fn bytes_from_android_ipc() {
        assert_eq!(bytes_of_json(&json!([0, 1, 255])), Some(vec![0, 1, 255]));
        assert_eq!(bytes_of_json(&json!([])), Some(vec![]));
        assert_eq!(bytes_of_json(&json!([256])), None);
        assert_eq!(bytes_of_json(&json!([-1])), None);
        assert_eq!(bytes_of_json(&json!({ "0": 1 })), None);
        assert_eq!(bytes_of_json(&json!("AAE=")), None);
    }
}
