//! Browser request lifetimes. Never replay or undo a tool on cancellation.
use super::{AgentBatch, Error, Result};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

#[derive(Default)]
pub struct Requests(Mutex<HashMap<String, Arc<State>>>);

#[derive(Default)]
struct State {
    cancelled: AtomicBool,
    progress: Mutex<AgentBatch>,
}

pub struct Running<'a> {
    owner: &'a Requests,
    id: Option<String>,
    state: Arc<State>,
}
impl Requests {
    pub fn start(&self, id: Option<String>) -> Result<Running<'_>> {
        let state = Arc::default();
        if let Some(key) = &id {
            if key.len() != 36 || !key.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
                return Err(Error::message(400, "잘못된 요청 번호입니다."));
            }
            let mut active = self.0.lock().unwrap();
            if active.contains_key(key) {
                return Err(Error::message(409, "이미 처리 중인 요청입니다."));
            }
            active.insert(key.clone(), Arc::clone(&state));
        }
        Ok(Running {
            owner: self,
            id,
            state,
        })
    }
    pub(super) fn progress(&self, id: &str, known: &[usize]) -> serde_json::Value {
        let state = self.0.lock().unwrap().get(id).cloned();
        state.map_or_else(
            || serde_json::json!({"states":[]}),
            |s| s.progress.lock().unwrap().snapshot_after(known),
        )
    }
    pub fn cancel(&self, id: &str) -> bool {
        let active = self.0.lock().unwrap();
        let Some(flag) = active.get(id) else {
            return false;
        };
        flag.cancelled.store(true, Ordering::Release);
        // Tasks waiting behind in-flight peers do not yet have a worker to
        // poll the cancellation flag. Mark only those as skipped immediately.
        for state in &mut flag.progress.lock().unwrap().states {
            if *state == "queued" {
                *state = "skipped";
            }
        }
        true
    }
}
impl Running<'_> {
    // Requests from the UI have unique IDs. Legacy clients without an ID
    // still poll the original process-wide endpoint.
    pub(super) fn batch<'a>(&'a self, legacy: &'a Mutex<AgentBatch>) -> &'a Mutex<AgentBatch> {
        if self.id.is_some() {
            &self.state.progress
        } else {
            legacy
        }
    }
    pub fn active(&self) -> bool {
        !self.state.cancelled.load(Ordering::Acquire)
    }
}
impl Drop for Running<'_> {
    fn drop(&mut self) {
        if let Some(id) = &self.id {
            self.owner.0.lock().unwrap().remove(id);
        }
    }
}

#[test]
fn cancellation_is_scoped_and_expires() {
    let requests = Requests::default();
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let a = requests.start(Some(id.into())).ok().unwrap();
    let b = requests.start(None).ok().unwrap();
    assert!(requests.start(Some(id.into())).is_err());
    assert!(requests.cancel(id));
    assert!(!a.active() && b.active());
    drop(a);
    assert!(!requests.cancel(id));
}

#[test]
fn progress_and_cancellation_are_isolated_across_tabs() {
    let requests = Requests::default();
    let shared = Mutex::new(AgentBatch::default());
    let left = "01234567-89ab-cdef-0123-456789abcdef";
    let right = "01234567-89ab-cdef-0123-456789abcdee";
    let a = requests.start(Some(left.into())).ok().unwrap();
    let b = requests.start(Some(right.into())).ok().unwrap();
    let legacy = requests.start(None).ok().unwrap();
    a.batch(&shared).lock().unwrap().states.push("queued");
    b.batch(&shared).lock().unwrap().states.push("running");
    assert!(legacy.batch(&shared).lock().unwrap().states.is_empty());
    assert_eq!(requests.progress(left, &[])["states"][0], "queued");
    assert_eq!(requests.progress(right, &[])["states"][0], "running");
    assert!(requests.cancel(left));
    assert!(!a.active() && b.active() && legacy.active());
    assert_eq!(requests.progress(left, &[])["states"][0], "skipped");
    assert_eq!(requests.progress(right, &[])["states"][0], "running");
    drop(a);
    assert_eq!(
        requests.progress(left, &[])["states"],
        serde_json::json!([])
    );
    assert_eq!(requests.progress(right, &[])["states"][0], "running");
}

#[test]
fn finished_answers_are_sent_once() {
    let mut batch = AgentBatch {
        states: vec!["done", "running", "done"],
        results: vec![
            serde_json::json!({"reply":"a"}),
            serde_json::Value::Null,
            serde_json::json!({"reply":"c"}),
        ],
        ..Default::default()
    };
    let first = batch.snapshot_after(&[]);
    assert_eq!(
        first["results"],
        serde_json::json!({"0":{"reply":"a"},"2":{"reply":"c"}})
    );
    assert_eq!(
        batch.snapshot_after(&[0])["results"],
        serde_json::json!({"2":{"reply":"c"}})
    );
    batch.results[1] = serde_json::json!({"reply":"b"});
    assert!(batch.snapshot_after(&[0, 1, 2]).get("results").is_none());
}
