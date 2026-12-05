//! Per-controller, latest-wins HTTP state pushes.
//!
//! WLED control calls (`POST /json/state`) go through a [`PushGate`]: every controller has its
//! own slot and its own drain task, so a dead or slow controller only ever delays itself. While
//! a push to a controller is in flight, a newer one replaces any older pending one (the
//! superseded caller gets [`Push::Superseded`]); the queue is therefore one deep, never grows,
//! and a stale effect is never sent after a newer state. Each request is bounded by the HTTP
//! client's (short) timeout.
use reqwest::Client;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

use super::protocol::post_state;

/// Outcome of one push.
#[derive(Debug, PartialEq)]
pub(super) enum Push {
    /// The controller accepted the state.
    Ok,
    /// Transport error, timeout or non-2xx status.
    Failed(String),
    /// A newer push for the same controller replaced this one before it was sent.
    Superseded,
}

struct Job {
    payload: Value,
    tx: oneshot::Sender<Push>,
}

#[derive(Default)]
struct Slot {
    pending: Option<Job>,
    running: bool,
}

pub(super) struct PushGate {
    client: Client,
    slots: Mutex<HashMap<String, Arc<Mutex<Slot>>>>,
}

impl PushGate {
    pub(super) fn new(client: Client) -> Self {
        Self { client, slots: Mutex::new(HashMap::new()) }
    }

    /// Queue `payload` for `ip`, replacing any older pending push; resolves when this push was
    /// sent (or superseded).
    pub(super) fn submit(&self, ip: &str, payload: Value) -> oneshot::Receiver<Push> {
        let (tx, rx) = oneshot::channel();
        let slot = self.slots.lock().unwrap().entry(ip.to_string()).or_default().clone();
        let spawn = {
            let mut s = slot.lock().unwrap();
            if let Some(old) = s.pending.replace(Job { payload, tx }) {
                let _ = old.tx.send(Push::Superseded);
            }
            !std::mem::replace(&mut s.running, true)
        };
        if spawn {
            tokio::spawn(drain(self.client.clone(), ip.to_string(), slot));
        }
        rx
    }

    /// `submit` and wait for the outcome (bounded by the client timeout plus at most one
    /// in-flight older push).
    pub(super) async fn push(&self, ip: &str, payload: Value) -> Push {
        self.submit(ip, payload).await.unwrap_or_else(|_| Push::Failed("push task ended".into()))
    }
}

async fn drain(client: Client, ip: String, slot: Arc<Mutex<Slot>>) {
    loop {
        let job = {
            let mut s = slot.lock().unwrap();
            match s.pending.take() {
                Some(j) => j,
                None => {
                    s.running = false;
                    return;
                }
            }
        };
        let started = std::time::Instant::now();
        let res = match post_state(&client, &ip, &job.payload).await {
            Ok(()) => Push::Ok,
            Err(e) => Push::Failed(super::health::describe_error(&e, started.elapsed())),
        };
        let _ = job.tx.send(res);
    }
}
