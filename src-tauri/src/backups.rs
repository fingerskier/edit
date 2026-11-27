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
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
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
    /// Windows that have closed. Held while files change, so a write that is
    /// still under way cannot land after its window's backups were cleared.
    closed: Mutex<HashSet<String>>,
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
        let mut last = String::new();
        // Between creating the lock file and locking it, another copy that is
        // starting too may take this session for an abandoned one and remove
        // it. Then this one is no good: start another.
        for _ in 0..5 {
            match Self::try_open(root) {
                Ok(b) => return Ok(b),
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    fn try_open(root: &Path) -> R<Backups> {
        let stamp = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        static SESSIONS: AtomicU64 = AtomicU64::new(0);
        let dir = root.join(format!("{}-{}-{}", std::process::id(), stamp, SESSIONS.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&dir).map_err(err)?;
        let lock = File::create(dir.join(LOCK)).map_err(err)?;
        lock.try_lock().map_err(err)?;
        if !dir.join(LOCK).is_file() {
            return Err("backup session was removed while starting".into());
        }
        Ok(Backups {
            root: root.to_path_buf(),
            dir,
            _lock: lock,
            adopted: AtomicBool::new(false),
            seq: AtomicU64::new(0),
            closed: Mutex::new(HashSet::new()),
        })
    }

    fn guard(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.closed.lock().unwrap_or_else(|e| e.into_inner())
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
        let closed = self.guard();
        if closed.contains(window) {
            return Err("the window has closed".into());
        }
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
        let _guard = self.guard();
        match fs::remove_file(self.file(window, id)?) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(err(e)),
            _ => Ok(()),
        }
    }

    /// A window has closed with the user's consent: drop its backups, and
    /// accept no more for it.
    pub fn close(&self, window: &str) {
        self.guard().insert(window.to_string());
        self.clear(window);
    }

    /// Drop every backup of one window: the user chose to give up its unsaved
    /// changes (closing it, or reloading it).
    pub fn clear(&self, window: &str) {
        if !valid(window) {
            return;
        }
        let _guard = self.guard();
        let prefix = format!("{window}-");
        for entry in fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    /// What a window's UI should reopen as it starts.
    ///
    /// Always: this window's own backups, which are there only if its UI went
    /// away without the user being asked (the page was reloaded or crashed
    /// while the process lived). They get new ids, since a fresh UI numbers
    /// its tabs from one again.
    ///
    /// For the first window to ask in this process: what copies of the app
    /// that are no longer running left behind. Each backup is moved, never
    /// copied and deleted, so a crash during this still leaves exactly one.
    pub fn adopt(&self, window: &str) -> Vec<Adopted> {
        let mut out = Vec::new();
        if !valid(window) {
            return out;
        }
        let _guard = self.guard();
        let prefix = format!("{window}-");
        let mut own: Vec<PathBuf> = fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.extension().is_some_and(|e| e == "json")
                    && p.file_name().is_some_and(|n| n.to_string_lossy().starts_with(&prefix))
            })
            .collect();
        own.sort();
        for file in own {
            let id = format!("r{}", self.seq.fetch_add(1, Ordering::Relaxed));
            let Ok(target) = self.file(window, &id) else { continue };
            if let Ok(data) = fs::rename(&file, &target).and_then(|_| fs::read_to_string(&target)) {
                out.push(Adopted { id, data });
            }
        }
        if self.adopted.swap(true, Ordering::SeqCst) {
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

    #[test]
    fn a_reloaded_window_gets_its_own_backups_back_under_new_ids() {
        let root = root("reload");
        let b = Backups::open(&root).unwrap();
        assert!(b.adopt("main").is_empty());
        b.write("main", "t1", "still unsaved").unwrap();
        b.write("w2", "t1", "another window").unwrap();
        // The page reloads without the user being asked: nothing was cleared.
        let got = b.adopt("main");
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].data, "still unsaved");
        assert_ne!(got[0].id, "t1", "a fresh UI will use t1 for a new tab");
        assert!(!b.file("main", "t1").unwrap().exists());
        assert_eq!(fs::read_to_string(b.file("main", &got[0].id).unwrap()).unwrap(), "still unsaved");
        assert!(b.file("w2", "t1").unwrap().exists());
        // A reload the user agreed to clears first, so nothing comes back.
        b.clear("main");
        assert!(b.adopt("main").is_empty());
    }

    #[test]
    fn nothing_is_written_for_a_window_that_has_closed() {
        let root = root("closed");
        let b = Backups::open(&root).unwrap();
        b.write("w2", "t1", "a").unwrap();
        b.close("w2");
        assert!(!b.file("w2", "t1").unwrap().exists());
        // A write that was already on its way arrives late.
        assert!(b.write("w2", "t1", "late").is_err());
        assert!(!b.file("w2", "t1").unwrap().exists());
        b.write("main", "t1", "other windows carry on").unwrap();
    }
}
