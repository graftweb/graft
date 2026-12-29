//! What the plugin keeps on disk, under <app data>/graft/: packages/ (the files of the packages the protocol serves,
//! content-addressed) and objects/ (the file contents of the storage backend, one file per object).

use crate::error::{Error, Result};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

pub struct Store {
    pub root: PathBuf,
    next: AtomicU32,
    writers: Mutex<HashMap<u32, Writer>>,
    files: Mutex<HashMap<u32, File>>,
}

struct Writer {
    file: File,
    tmp: PathBuf,
    id: String,
    size: u64,
}

fn check_hex(sha: &str) -> Result<()> {
    if sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
        Ok(())
    } else {
        Err(Error::invalid(format!("{sha:?} is not a SHA-256 in lowercase hex")))
    }
}

/// Object ids are what the storage engine makes: 32 lowercase hex digits (newObjectId).
fn check_id(id: &str) -> Result<()> {
    if (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        Ok(())
    } else {
        Err(Error::invalid(format!("{id:?} is not an object id")))
    }
}

/// Writes a file whole and in place of what was there: a temporary file, then a rename.
fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    let dir = path.parent().expect("a parent");
    fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".tmp-{}", std::process::id()));
    {
        let mut f = File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

impl Store {
    pub fn new(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(root.join("packages"))?;
        fs::create_dir_all(root.join("objects").join(".tmp"))?;
        Ok(Store { root, next: AtomicU32::new(1), writers: Mutex::new(HashMap::new()), files: Mutex::new(HashMap::new()) })
    }

    fn handle(&self) -> u32 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }

    // ---- packages ----

    pub fn package_path(&self, sha: &str) -> PathBuf {
        self.root.join("packages").join(&sha[..2]).join(sha)
    }

    pub fn pkg_have(&self, hashes: &[String]) -> Result<Vec<bool>> {
        hashes.iter().map(|h| check_hex(h).map(|_| self.package_path(h).is_file())).collect()
    }

    /// Stores a package file under its SHA-256, refusing data that does not match.
    pub fn pkg_put(&self, sha: &str, data: &[u8]) -> Result<bool> {
        check_hex(sha)?;
        let actual = sha256_hex(data);
        if actual != sha {
            return Err(Error::invalid(format!("content does not match sha256 {sha}")));
        }
        let path = self.package_path(sha);
        if path.is_file() {
            return Ok(false);
        }
        write_atomic(&path, data)?;
        Ok(true)
    }

    // ---- objects (ContentBackend) ----

    fn object_path(&self, id: &str) -> PathBuf {
        self.root.join("objects").join(&id[..2]).join(id)
    }

    pub fn obj_create(&self, id: &str) -> Result<u32> {
        check_id(id)?;
        let h = self.handle();
        let tmp = self.root.join("objects").join(".tmp").join(format!("{id}.{h}"));
        let file = File::create(&tmp)?;
        self.writers.lock().unwrap().insert(h, Writer { file, tmp, id: id.to_string(), size: 0 });
        Ok(h)
    }

    pub fn obj_append(&self, h: u32, data: &[u8]) -> Result<()> {
        let mut w = self.writers.lock().unwrap();
        let w = w.get_mut(&h).ok_or_else(|| Error::Storage("E_STORAGE_CLOSED", "the writer is closed".into()))?;
        w.file.write_all(data)?;
        w.size += data.len() as u64;
        Ok(())
    }

    pub fn obj_commit(&self, h: u32) -> Result<u64> {
        let w = self.writers.lock().unwrap().remove(&h).ok_or_else(|| Error::Storage("E_STORAGE_CLOSED", "the writer is closed".into()))?;
        w.file.sync_all()?;
        let path = self.object_path(&w.id);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::rename(&w.tmp, &path)?;
        Ok(w.size)
    }

    pub fn obj_abort(&self, h: u32) -> Result<()> {
        if let Some(w) = self.writers.lock().unwrap().remove(&h) {
            drop(w.file);
            let _ = fs::remove_file(&w.tmp);
        }
        Ok(())
    }

    pub fn obj_size(&self, id: &str) -> Result<u64> {
        check_id(id)?;
        Ok(fs::metadata(self.object_path(id)).map_err(|_| Error::not_found(format!("object {id}")))?.len())
    }

    pub fn obj_read(&self, id: &str, offset: u64, length: u64) -> Result<Vec<u8>> {
        check_id(id)?;
        let mut f = File::open(self.object_path(id)).map_err(|_| Error::not_found(format!("object {id}")))?;
        read_at(&mut f, offset, length)
    }

    pub fn obj_remove(&self, id: &str) -> Result<()> {
        check_id(id)?;
        match fs::remove_file(self.object_path(id)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    pub fn obj_list(&self) -> Result<Vec<String>> {
        let mut out = Vec::new();
        for dir in fs::read_dir(self.root.join("objects"))? {
            let dir = dir?;
            if dir.file_name() == ".tmp" || !dir.file_type()?.is_dir() {
                continue;
            }
            for f in fs::read_dir(dir.path())? {
                out.push(f?.file_name().to_string_lossy().into_owned());
            }
        }
        Ok(out)
    }

    pub fn obj_open(&self, id: &str, write: bool) -> Result<u32> {
        check_id(id)?;
        let path = self.object_path(id);
        let f = OpenOptions::new().read(true).write(write).open(&path).map_err(|_| Error::not_found(format!("object {id}")))?;
        let h = self.handle();
        self.files.lock().unwrap().insert(h, f);
        Ok(h)
    }

    fn with_file<T>(&self, h: u32, f: impl FnOnce(&mut File) -> Result<T>) -> Result<T> {
        let mut files = self.files.lock().unwrap();
        let file = files.get_mut(&h).ok_or_else(|| Error::Storage("E_STORAGE_CLOSED", "the file is closed".into()))?;
        f(file)
    }

    pub fn file_size(&self, h: u32) -> Result<u64> {
        self.with_file(h, |f| Ok(f.metadata()?.len()))
    }
    pub fn file_read(&self, h: u32, offset: u64, length: u64) -> Result<Vec<u8>> {
        self.with_file(h, |f| read_at(f, offset, length))
    }
    pub fn file_write(&self, h: u32, offset: u64, data: &[u8]) -> Result<u64> {
        self.with_file(h, |f| {
            f.seek(SeekFrom::Start(offset))?;
            f.write_all(data)?;
            Ok(data.len() as u64)
        })
    }
    pub fn file_truncate(&self, h: u32, size: u64) -> Result<()> {
        self.with_file(h, |f| Ok(f.set_len(size)?))
    }
    pub fn file_flush(&self, h: u32) -> Result<()> {
        self.with_file(h, |f| Ok(f.sync_data()?))
    }
    pub fn file_close(&self, h: u32) -> Result<()> {
        if let Some(f) = self.files.lock().unwrap().remove(&h) {
            f.sync_all()?;
        }
        Ok(())
    }

    pub fn usage(&self) -> u64 {
        fn walk(p: &Path) -> u64 {
            fs::read_dir(p).map(|rd| rd.flatten().map(|e| match e.file_type() {
                Ok(t) if t.is_dir() => walk(&e.path()),
                Ok(_) => e.metadata().map(|m| m.len()).unwrap_or(0),
                Err(_) => 0,
            }).sum()).unwrap_or(0)
        }
        walk(&self.root)
    }
}

fn read_at(f: &mut File, offset: u64, length: u64) -> Result<Vec<u8>> {
    let size = f.metadata()?.len();
    if offset >= size {
        return Ok(Vec::new());
    }
    let n = length.min(size - offset);
    f.seek(SeekFrom::Start(offset))?;
    let mut buf = vec![0; n as usize];
    f.read_exact(&mut buf)?;
    Ok(buf)
}

/// The SHA-256 of data, in lowercase hex (the form package files are named by).
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    Sha256::digest(data).iter().fold(String::with_capacity(64), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        let dir = std::env::temp_dir().join(format!("graft-store-test-{}-{}", std::process::id(), rand_id()));
        Store::new(dir).unwrap()
    }
    fn rand_id() -> u64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as u64
    }

    #[test]
    fn packages_are_content_addressed() {
        let s = store();
        let sha = sha256_hex(b"hello");
        assert_eq!(s.pkg_have(&[sha.clone()]).unwrap(), vec![false]);
        assert!(s.pkg_put(&sha, b"hello").unwrap());
        assert!(!s.pkg_put(&sha, b"hello").unwrap());
        assert_eq!(s.pkg_have(&[sha.clone()]).unwrap(), vec![true]);
        assert!(s.pkg_put(&sha, b"other").is_err());
        assert!(s.pkg_put("../x", b"").is_err());
    }

    #[test]
    fn objects_write_read_open_remove() {
        let s = store();
        let id = "0123456789abcdef0123456789abcdef";
        let w = s.obj_create(id).unwrap();
        s.obj_append(w, b"hello ").unwrap();
        s.obj_append(w, b"world").unwrap();
        assert_eq!(s.obj_commit(w).unwrap(), 11);
        assert_eq!(s.obj_size(id).unwrap(), 11);
        assert_eq!(s.obj_read(id, 6, 100).unwrap(), b"world");
        assert_eq!(s.obj_read(id, 50, 1).unwrap(), b"");
        let h = s.obj_open(id, true).unwrap();
        assert_eq!(s.file_write(h, 0, b"HELLO").unwrap(), 5);
        s.file_truncate(h, 8).unwrap();
        assert_eq!(s.file_read(h, 0, 100).unwrap(), b"HELLO wo");
        s.file_close(h).unwrap();
        assert!(s.file_read(h, 0, 1).is_err());
        assert_eq!(s.obj_list().unwrap(), vec![id.to_string()]);
        s.obj_remove(id).unwrap();
        s.obj_remove(id).unwrap();
        assert!(s.obj_size(id).is_err());
        let a = s.obj_create(id).unwrap();
        s.obj_abort(a).unwrap();
        assert!(s.obj_size(id).is_err());
        assert!(s.obj_create("../../etc").is_err());
    }
}
