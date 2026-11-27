//! Backups of unsaved text, so a crash does not lose it.
//!
//! Every running copy of the app owns one directory under `<config>/backups`
//! and holds a lock on a `lock` file in it for as long as it lives. The UI
//! writes one small file per unsaved tab there and removes it when the tab is
//! saved or closed. A directory whose lock can be taken belongs to a copy that
//! is gone without cleaning up: the next start adopts what it left behind.

use crate::fsops::{err, R};
use serde::Serialize;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

const LOCK: &str = "lock";
const MAX_BACKUP_BYTES: usize = 64 * 1024 * 1024;

pub struct Backups {
    root: PathBuf,
    dir: PathBuf,
    /// Held for the life of the process; the OS releases it however we end.
    _lock: File,
    adopted: AtomicBool,
    seq: AtomicU64,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Adopted {
    /// The id the backup now has in this session, under the adopting window.
    pub id: String,
    pub data: String,
}

fn valid(part: &str) -> bool {
    !part.is_empty() && part.len() <= 40 && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

impl Backups {
    /// Start a session under `root` (`<config>/backups`).
    pub fn open(root: &Path) -> R<Backups> {
        let stamp = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        static SESSIONS: AtomicU64 = AtomicU64::new(0);
        let dir = root.join(format!("{}-{}-{}", std::process::id(), stamp, SESSIONS.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&dir).map_err(err)?;
        let lock = File::create(dir.join(LOCK)).map_err(err)?;
        lock.try_lock().map_err(err)?;
        Ok(Backups { root: root.to_path_buf(), dir, _lock: lock, adopted: AtomicBool::new(false), seq: AtomicU64::new(0) })
    }

    fn file(&self, window: &str, id: &str) -> R<PathBuf> {
        if !valid(window) || !valid(id) {
            return Err("invalid backup id".into());
        }
        Ok(self.dir.join(format!("{window}-{id}.json")))
    }

    /// Store a tab's backup, replacing the previous one in a single step.
    pub fn write(&self, window: &str, id: &str, data: &str) -> R<()> {
        if data.len() > MAX_BACKUP_BYTES {
            return Err("too large to back up".into());
        }
        let path = self.file(window, id)?;
        let tmp = self.dir.join(format!(".{}.tmp", self.seq.fetch_add(1, Ordering::Relaxed)));
        let written = File::create(&tmp).and_then(|mut f| {
            f.write_all(data.as_bytes())?;
            f.sync_all()
        });
        if let Err(e) = written.and_then(|_| fs::rename(&tmp, &path)) {
            let _ = fs::remove_file(&tmp);
            return Err(err(e));
        }
        Ok(())
    }

    pub fn delete(&self, window: &str, id: &str) -> R<()> {
        match fs::remove_file(self.file(window, id)?) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(err(e)),
            _ => Ok(()),
        }
    }

    /// Drop every backup of one window: it has closed with the user's consent,
    /// or its UI is starting afresh.
    pub fn clear(&self, window: &str) {
        if !valid(window) {
            return;
        }
        let prefix = format!("{window}-");
        for entry in fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    /// Take over what copies of the app that are no longer running left
    /// behind, giving the backups to `window`. Only the first call in a
    /// process does anything. Each backup is moved, never copied and deleted,
    /// so a crash during this still leaves exactly one copy.
    pub fn adopt(&self, window: &str) -> Vec<Adopted> {
        let mut out = Vec::new();
        if !valid(window) || self.adopted.swap(true, Ordering::SeqCst) {
            return out;
        }
        let mut sessions: Vec<PathBuf> = fs::read_dir(&self.root)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir() && *p != self.dir)
            .collect();
        sessions.sort();
        for session in sessions {
            let Ok(lock) = File::options().write(true).open(session.join(LOCK)) else {
                // No lock file: a copy that is only just starting, or debris.
                let age = fs::metadata(&session).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
                if age.is_some_and(|a| a > Duration::from_secs(60)) {
                    let _ = fs::remove_dir_all(&session);
                }
                continue;
            };
            if lock.try_lock().is_err() {
                continue; // its owner is alive
            }
            let mut files: Vec<PathBuf> = fs::read_dir(&session)
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|e| e == "json"))
                .collect();
            files.sort();
            let mut complete = true;
            for file in files {
                let id = format!("r{}", self.seq.fetch_add(1, Ordering::Relaxed));
                let Ok(target) = self.file(window, &id) else { continue };
                match fs::rename(&file, &target).and_then(|_| fs::read_to_string(&target)) {
                    Ok(data) => out.push(Adopted { id, data }),
                    Err(_) => complete = false,
                }
            }
            drop(lock);
            // Something that could not be moved stays for a later start.
            if complete {
                let _ = fs::remove_dir_all(&session);
            }
        }
        out
    }

    /// Clean exit: remove the session unless it still holds backups (a window
    /// that went away without being asked about its unsaved changes).
    pub fn finish(&self) {
        let left = fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .any(|e| e.path().extension().is_some_and(|x| x == "json"));
        if !left {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("fedit-backups-{}-{}", std::process::id(), name));
        let _ = fs::remove_dir_all(&d);
        d
    }

    fn sessions(root: &Path) -> usize {
        fs::read_dir(root).unwrap().count()
    }

    #[test]
    fn a_dead_session_is_adopted_once_and_a_live_one_is_left_alone() {
        let root = root("adopt");
        let crashed = Backups::open(&root).unwrap();
        crashed.write("main", "t1", "one").unwrap();
        crashed.write("w2", "t1", "two").unwrap();
        let live = Backups::open(&root).unwrap();
        live.write("main", "t1", "live").unwrap();
        // The process dies: its lock goes, its files stay.
        drop(crashed);

        let next = Backups::open(&root).unwrap();
        let mut got = next.adopt("main");
        got.sort_by(|a, b| a.data.cmp(&b.data));
        assert_eq!(got.iter().map(|a| a.data.as_str()).collect::<Vec<_>>(), ["one", "two"]);
        // Adopted backups now live in the new session under their new ids.
        for a in &got {
            assert_eq!(fs::read_to_string(next.file("main", &a.id).unwrap()).unwrap(), a.data);
        }
        assert_eq!(sessions(&root), 2, "the dead session is removed, the live one kept");
        assert_eq!(fs::read_to_string(live.file("main", "t1").unwrap()).unwrap(), "live");
        // Only the first window of a process adopts.
        assert!(next.adopt("w2").is_empty());

        // If this one dies too, the adopted backups are found again.
        drop(next);
        let later = Backups::open(&root).unwrap();
        assert_eq!(later.adopt("main").len(), 2);
    }

    #[test]
    fn backups_are_replaced_deleted_and_cleared_per_window() {
        let root = root("write");
        let b = Backups::open(&root).unwrap();
        b.write("w1", "t1", "a").unwrap();
        b.write("w1", "t1", "b").unwrap();
        b.write("w1", "t2", "c").unwrap();
        b.write("w10", "t1", "other window").unwrap();
        assert_eq!(fs::read_to_string(b.file("w1", "t1").unwrap()).unwrap(), "b");
        b.delete("w1", "t2").unwrap();
        b.delete("w1", "t2").unwrap();
        assert!(!b.file("w1", "t2").unwrap().exists());
        b.clear("w1");
        assert!(!b.file("w1", "t1").unwrap().exists());
        assert!(b.file("w10", "t1").unwrap().exists());
        // Nothing but plain names reaches the file system.
        assert!(b.write("../x", "t1", "").is_err());
        assert!(b.write("w1", "a/b", "").is_err());
        assert!(b.write("w1", "", "").is_err());

        // A clean exit keeps a session that still has backups, removes an empty one.
        b.finish();
        assert!(b.dir.exists());
        b.clear("w10");
        b.finish();
        assert!(!b.dir.exists());
    }
}
