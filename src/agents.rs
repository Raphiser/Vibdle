// Keep a worker occupied until its turn
// returns, including network waits. Never spawn a separate thread per job.
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::{Duration, Instant},
};

pub const MAX_RUNNING: usize = 3;
pub const MAX_TASKS: usize = 32;
pub const MAX_PROMPT_BYTES: usize = 64 * 1024;
const SLOT_WAIT: Duration = Duration::from_secs(120);

pub fn validate_batch(tasks: &[String]) -> crate::Result<()> {
    if !(1..=MAX_TASKS).contains(&tasks.len()) {
        return Err(format!("한 번에 작업을 1~{MAX_TASKS}개 입력하세요."));
    }
    for (index, task) in tasks.iter().enumerate() {
        if task.trim().is_empty() || task.len() > MAX_PROMPT_BYTES {
            return Err(format!(
                "{}번째 작업이 비어 있거나 UTF-8 기준 {MAX_PROMPT_BYTES}바이트를 넘었습니다.",
                index + 1
            ));
        }
    }
    Ok(())
}

pub fn run<T: Send>(jobs: &[String], execute: impl Fn(&str) -> T + Sync) -> Vec<T> {
    run_indexed(jobs, |_, job| execute(job))
}

pub fn run_indexed<T: Send>(jobs: &[String], execute: impl Fn(usize, &str) -> T + Sync) -> Vec<T> {
    let next = AtomicUsize::new(0);
    let mut results = thread::scope(|scope| {
        let workers: Vec<_> = (0..jobs.len().min(MAX_RUNNING))
            .map(|_| {
                scope.spawn(|| {
                    let mut completed = Vec::new();
                    loop {
                        let index = next.fetch_add(1, Ordering::Relaxed);
                        let Some(job) = jobs.get(index) else { break };
                        completed.push((index, execute(index, job)));
                    }
                    completed
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|w| w.join().expect("worker panicked"))
            .collect::<Vec<_>>()
    });
    results.sort_unstable_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, result)| result).collect()
}

// OS locks are released on process exit. Tabs, CLI commands and new UI
// processes sharing this temporary directory use the same three permits.
pub fn permit(check: impl Fn() -> crate::Result<()>) -> crate::Result<std::fs::File> {
    acquire(SLOT_WAIT, check)
}

fn acquire(
    timeout: Duration,
    check: impl Fn() -> crate::Result<()>,
) -> crate::Result<std::fs::File> {
    use std::fs::{OpenOptions, TryLockError};
    check()?;
    let deadline = Instant::now() + timeout;
    let dir = std::env::temp_dir();
    // Linux accounts share /tmp and cannot open each other's lock files.
    #[cfg(target_os = "linux")]
    let owner = format!("{}-", unsafe { libc::geteuid() });
    #[cfg(not(target_os = "linux"))]
    let owner = "";
    let mut files = (0..MAX_RUNNING)
        .map(|i| {
            OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(dir.join(format!("vibdle-worker-{owner}{i}.lock")))
        })
        .collect::<std::io::Result<Vec<_>>>()
        .map_err(|_| "에이전트 잠금 파일 열기 실패")?;
    loop {
        check()?;
        if Instant::now() >= deadline {
            return Err("실행 슬롯 대기 시간이 초과되어 작업을 시작하지 않았습니다.".into());
        }
        for index in 0..files.len() {
            match files[index].try_lock() {
                Ok(()) => {
                    check()?;
                    return Ok(files.swap_remove(index));
                }
                Err(TryLockError::WouldBlock) => (),
                Err(_) => return Err("에이전트 실행 한도 확인 실패".into()),
            }
        }
        thread::sleep(
            Duration::from_millis(60).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
}
// Exercise the actual queue and OS permits without concurrent inference.
pub fn check_queue() -> crate::Result<usize> {
    let jobs = vec![String::new(); 6];
    let peak = AtomicUsize::new(0);
    let active = AtomicUsize::new(0);
    let results = run_indexed(&jobs, |i, _| -> crate::Result<usize> {
        let _lock = acquire(Duration::from_millis(300), || Ok(()))?;
        peak.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
        thread::sleep(Duration::from_millis(15));
        active.fetch_sub(1, Ordering::SeqCst);
        Ok(i)
    });
    for (index, result) in results.into_iter().enumerate() {
        if result? != index {
            return Err("작업 순서 불일치".into());
        }
    }
    Ok(peak.load(Ordering::SeqCst))
}

pub fn diagnostic_permit(check: impl Fn() -> crate::Result<()>) -> crate::Result<std::fs::File> {
    acquire(Duration::from_secs(2), check)
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;
    #[test]
    fn expired_wait_and_user_cancellation_have_different_causes() {
        let timeout = acquire(Duration::ZERO, || Ok(())).unwrap_err();
        assert!(timeout.contains("대기 시간이 초과"));
        let stopped = acquire(Duration::ZERO, || Err("중단".into())).unwrap_err();
        assert_eq!(stopped, "중단");
    }

    #[test]
    fn manual_batch_boundaries_are_in_utf8_bytes() {
        assert!(validate_batch(&[]).is_err());
        assert!(validate_batch(&["  ".into()]).is_err());
        assert!(validate_batch(&vec!["일".into(); 32]).is_ok());
        assert!(validate_batch(&vec!["일".into(); 33]).is_err());
        let boundary = "한".repeat(21_845) + "a";
        assert!(validate_batch(std::slice::from_ref(&boundary)).is_ok());
        assert!(validate_batch(&[boundary + "b"]).is_err());
    }

    #[test]
    fn three_running_and_pending_work_survives_failure() {
        let jobs: Vec<_> = (0..32).map(|i| i.to_string()).collect();
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let first_wave = Barrier::new(3);
        let results = run(&jobs, |job| {
            let index: usize = job.parse().unwrap();
            let busy = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(busy, Ordering::SeqCst);
            if index < 3 {
                first_wave.wait();
            }
            active.fetch_sub(1, Ordering::SeqCst);
            if index == 1 {
                Err("timeout")
            } else {
                Ok(index)
            }
        });
        assert_eq!(peak.load(Ordering::SeqCst), 3);
        assert_eq!(results.len(), 32);
        for (i, result) in results.into_iter().enumerate() {
            assert_eq!(result, if i == 1 { Err("timeout") } else { Ok(i) });
        }
    }
}
