//! Updates while people play. Every version of the server is a process of its own, with its own directory of files, and
//! they meet in one directory of sockets (`NEOBOX_RUN_DIR`; see DEPLOY.md):
//!
//! - `<build>.sock` serves one version: Caddy sends a request that names a build (`?b=<build>`) there, while the file
//!   `<build>.up` says that the version runs;
//! - `current.sock` serves everybody else. The newest version puts its own socket in that place, in one step;
//! - `<build>.ctl` is where the versions talk to each other. Caddy knows nothing of it, and only their own user can open it.
//!
//! The newest version tells the others to retire. A retired one opens no more rooms, sends whoever is in none to the new
//! version, reports its rooms there like a game node ([`crate::cluster`]), and ends once its last room has closed.

use crate::cluster::{self, BEAT_EVERY};
use crate::hub::Hub;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tracing::{debug, info};

/// What a finished match still writes (experience, profile numbers, times) gets this long after the last room closed.
const LAST_WRITES: Duration = Duration::from_secs(3);

/// Whether `id` looks like a build id (`client/build.ts`). It becomes part of a file name.
pub fn is_build(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// An HTTP client whose requests all go to the version `build` on this machine.
pub fn client(dir: &Path, build: &str) -> reqwest::Client {
    static CLIENTS: LazyLock<Mutex<HashMap<PathBuf, reqwest::Client>>> = LazyLock::new(Mutex::default);
    let path = dir.join(format!("{build}.ctl"));
    let make = |path: &PathBuf| {
        let builder = reqwest::Client::builder().timeout(Duration::from_secs(5));
        #[cfg(unix)]
        let builder = builder.unix_socket(path.clone());
        #[cfg(not(unix))]
        let _ = path;
        builder.build().unwrap_or_default()
    };
    CLIENTS.lock().unwrap().entry(path).or_insert_with_key(make).clone()
}

/// Resolves once this version is retired and its last room has closed. Until then it reports its rooms to the version
/// that took over.
pub async fn emptied(hub: &Hub) {
    let mut retired = hub.retired.subscribe();
    let _ = retired.wait_for(Option::is_some).await;
    let Some(dir) = hub.cfg.run_dir.as_deref() else { return };
    info!("a newer version has taken over: this one ends with its last room");
    let mut tick = tokio::time::interval(BEAT_EVERY);
    // what the current version said it had computed so far
    let mut theirs = None;
    loop {
        tokio::select! {
            _ = tick.tick() => {}
            _ = hub.beat.notified() => {}
            _ = retired.changed() => theirs = None,
        }
        let Some(newest) = retired.borrow_and_update().clone() else { continue };
        let beat = serde_json::to_vec(&cluster::beat(hub)).unwrap_or_default();
        let request = client(dir, &newest).post("http://neobox/internal/heartbeat").header("content-type", "application/json").body(beat);
        match request.send().await.and_then(reqwest::Response::error_for_status) {
            Ok(answer) => {
                let busy = answer.bytes().await.ok().and_then(|b| serde_json::from_slice::<cluster::Beaten>(&b).ok());
                if let Some(busy) = busy {
                    hub.add_load(theirs.replace(busy.busy_us), busy.busy_us);
                }
            }
            Err(e) => debug!("the current version cannot be reached: {e}"),
        }
        // no room is opened any more (see `Session::place_for`), so none stays none
        if hub.rooms.lock().unwrap().is_empty() {
            tokio::time::sleep(LAST_WRITES).await;
            info!("the last room has closed: this version ends");
            return;
        }
    }
}

#[cfg(unix)]
pub use sockets::serve;

#[cfg(unix)]
mod sockets {
    use super::{client, is_build};
    use crate::cluster;
    use crate::hub::Hub;
    use axum::extract::ConnectInfo;
    use axum::http::StatusCode;
    use axum::routing::post;
    use axum::{Extension, Json, Router};
    use serde::{Deserialize, Serialize};
    use std::io;
    use std::net::{Ipv4Addr, SocketAddr};
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::net::UnixListener;
    use tracing::{info, warn};

    /// How often the current version looks for others that do not know of it yet.
    const LOOK_EVERY: Duration = Duration::from_secs(10);

    #[derive(Serialize, Deserialize)]
    struct Retire {
        /// The version that took over.
        build: String,
    }

    /// Opens a socket at `path`, in the place of one left behind there.
    fn open(path: &Path, mode: u32) -> io::Result<UnixListener> {
        remove(path);
        let listener = UnixListener::bind(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))?;
        Ok(listener)
    }

    fn remove(path: &Path) {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => warn!(path = %path.display(), "cannot remove: {e}"),
            _ => {}
        }
    }

    /// The files of one version in the run directory.
    struct Files {
        dir: PathBuf,
        build: String,
    }

    impl Files {
        fn path(&self, kind: &str) -> PathBuf {
            self.dir.join(format!("{}.{kind}", self.build))
        }

        fn remove(&self) {
            // first what Caddy looks at
            for kind in ["up", "sock", "ctl"] {
                remove(&self.path(kind));
            }
        }
    }

    /// Serves `app` as the version `build` of the run directory `dir`, takes over from the version that was current, and
    /// ends some time after `stop`.
    pub async fn serve(hub: Arc<Hub>, app: Router, dir: PathBuf, build: String, stop: impl Future<Output = ()>) -> io::Result<()> {
        let files = Files { dir, build };
        // Caddy is the only one to connect, and says who is behind it
        let app = app.layer(Extension(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))));
        let own = open(&files.path("sock"), 0o660)?;
        let next = files.path("next");
        let current = open(&next, 0o660)?;
        let ours = std::fs::metadata(&next)?.ino();

        let place = files.dir.join("current.sock");
        let is_current = {
            let place = place.clone();
            move || std::fs::metadata(&place).is_ok_and(|m| m.ino() == ours)
        };
        let retire = {
            let (hub, is_current) = (hub.clone(), is_current.clone());
            move |Json(by): Json<Retire>| async move {
                if !is_build(&by.build) {
                    return StatusCode::BAD_REQUEST;
                }
                // two versions that start at once must not both retire: the one that holds the place stays
                if is_current() {
                    return StatusCode::CONFLICT;
                }
                hub.retired.send_replace(Some(by.build));
                StatusCode::NO_CONTENT
            }
        };
        let control = Router::new().route("/retire", post(retire)).merge(cluster::routes()).with_state(hub.clone());

        let (ending, _) = tokio::sync::watch::channel(false);
        let ended = || {
            let mut ending = ending.subscribe();
            async move {
                let _ = ending.wait_for(|e| *e).await;
            }
        };
        let mut serving = tokio::task::JoinSet::new();
        serving.spawn(axum::serve(own, app.clone()).with_graceful_shutdown(ended()).into_future());
        serving.spawn(axum::serve(current, app).with_graceful_shutdown(ended()).into_future());
        serving.spawn(axum::serve(open(&files.path("ctl"), 0o600)?, control).with_graceful_shutdown(ended()).into_future());
        // the others find a version by its `.up` file, so it comes last: whoever sees it can talk to this one
        std::fs::rename(&next, &place)?;
        std::fs::write(files.path("up"), "")?;
        // Caddy's `file` matcher finds only what Caddy may read
        std::fs::set_permissions(files.path("up"), std::fs::Permissions::from_mode(0o640))?;
        info!(build = %files.build, dir = %files.dir.display(), "neobox server listening: the current version");

        let take_over = async {
            let mut look = tokio::time::interval(LOOK_EVERY);
            loop {
                look.tick().await;
                if !is_current() {
                    return std::future::pending::<()>().await;
                }
                retire_others(&hub, &files).await;
            }
        };
        tokio::select! {
            _ = stop => {}
            _ = take_over => {}
        }
        if is_current() {
            remove(&place);
        }
        files.remove();
        ending.send_replace(true);
        while let Some(done) = serving.join_next().await {
            done.map_err(io::Error::other)??;
        }
        Ok(())
    }

    /// Tells every other version that this one is current, unless it reports here already. One that does not answer at all
    /// has died: its files go.
    async fn retire_others(hub: &Hub, files: &Files) {
        let entries = match std::fs::read_dir(&files.dir) {
            Ok(entries) => entries,
            Err(e) => return warn!(dir = %files.dir.display(), "cannot read the run directory: {e}"),
        };
        let reporting: Vec<String> = cluster::live_nodes(hub).into_iter().filter_map(|n| n.build).collect();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(build) = name.to_str().and_then(|n| n.strip_suffix(".up")).filter(|b| is_build(b)) else { continue };
            if build == files.build || reporting.iter().any(|b| b == build) {
                continue;
            }
            let body = serde_json::to_vec(&Retire { build: files.build.clone() }).unwrap_or_default();
            let request = client(&files.dir, build).post("http://neobox/retire").header("content-type", "application/json").body(body);
            match request.send().await.and_then(reqwest::Response::error_for_status) {
                Ok(_) => info!(build, "an older version retires"),
                Err(e) if e.is_connect() => {
                    info!(build, "an older version is gone");
                    Files { dir: files.dir.clone(), build: build.to_owned() }.remove();
                }
                Err(e) => warn!(build, "an older version did not answer: {e}"),
            }
        }
    }
}
