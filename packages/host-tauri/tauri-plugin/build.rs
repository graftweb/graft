const COMMANDS: &[&str] = &[
    "pkg_have", "pkg_put", "pkg_bind",
    "obj_create", "obj_append", "obj_commit", "obj_abort", "obj_size", "obj_read", "obj_remove", "obj_list",
    "obj_open", "file_size", "file_read", "file_write", "file_truncate", "file_flush", "file_close",
    "estimate",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
