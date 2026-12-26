//! Per-guest CPU shares inside one shared sidecar process.
//!
//! A cgroup quota belongs to the whole sidecar, so a guest's `cpus` share is
//! enforced here instead: execution time is charged to a token bucket as the
//! guest call is polled, and the epoch callback parks the guest when the bucket
//! is empty until its share refills. Wall-clock execution slices approximate
//! CPU time because guest compute runs synchronously in a worker thread.
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// The same period cgroup v2 uses for cpu.max, so the burst a guest can spend
// at once matches a cgroup quota.
const PERIOD: Duration = Duration::from_millis(100);

struct Bucket {
    rate: f64,
    tokens: f64,
    capacity: f64,
    last: Instant,
    // Set while a guest call is executing inside one poll. The epoch callback
    // samples it so a long CPU-bound poll is charged before it returns.
    active_since: Option<Instant>,
}

pub struct CpuLimiter {
    bucket: Option<Mutex<Bucket>>,
}

impl CpuLimiter {
    pub fn new(cpus: f64) -> Arc<Self> {
        // A whole core is no limit at all: one persistent instance serves one
        // request at a time, so it cannot use more than one core.
        if !cpus.is_finite() || cpus <= 0.0 || cpus >= 1.0 {
            return Self::unlimited();
        }
        let capacity = cpus * PERIOD.as_secs_f64();
        Arc::new(Self {
            bucket: Some(Mutex::new(Bucket {
                rate: cpus,
                tokens: capacity,
                capacity,
                last: Instant::now(),
                active_since: None,
            })),
        })
    }

    pub fn unlimited() -> Arc<Self> {
        Arc::new(Self { bucket: None })
    }

    pub fn begin_slice(&self) {
        let Some(bucket) = &self.bucket else {
            return;
        };
        let mut bucket = bucket.lock().unwrap();
        let now = Instant::now();
        refill(&mut bucket, now);
        bucket.active_since = Some(now);
    }

    pub fn end_slice(&self) {
        let Some(bucket) = &self.bucket else {
            return;
        };
        let mut bucket = bucket.lock().unwrap();
        let now = Instant::now();
        if let Some(started) = bucket.active_since.take() {
            charge_active(&mut bucket, now, started.elapsed());
        }
    }

    pub fn sample_over_budget(&self) -> bool {
        let Some(bucket) = &self.bucket else {
            return false;
        };
        let mut bucket = bucket.lock().unwrap();
        let now = Instant::now();
        if let Some(started) = bucket.active_since.take() {
            charge_active(&mut bucket, now, started.elapsed());
            bucket.active_since = Some(now);
        } else {
            refill(&mut bucket, now);
        }
        bucket.tokens <= 0.0
    }

    pub async fn wait_until_available(&self) {
        loop {
            let wait = {
                let Some(bucket) = &self.bucket else {
                    return;
                };
                let mut bucket = bucket.lock().unwrap();
                refill(&mut bucket, Instant::now());
                if bucket.tokens > 0.0 {
                    return;
                }
                let seconds = -bucket.tokens / bucket.rate;
                Duration::from_secs_f64(seconds).max(Duration::from_millis(1))
            };
            tokio::time::sleep(wait).await;
        }
    }
}

fn refill(bucket: &mut Bucket, now: Instant) {
    let elapsed = now.saturating_duration_since(bucket.last).as_secs_f64();
    bucket.last = now;
    bucket.tokens = (bucket.tokens + elapsed * bucket.rate).min(bucket.capacity);
}

// While the guest executes, the bucket earns at its rate and pays for the
// elapsed time at once, so a full bucket does not lose the credit it earns
// during a long slice.
fn charge_active(bucket: &mut Bucket, now: Instant, elapsed: Duration) {
    bucket.last = now;
    let seconds = elapsed.as_secs_f64();
    bucket.tokens = (bucket.tokens + seconds * bucket.rate - seconds).min(bucket.capacity);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unlimited_never_charges_or_waits() {
        let limiter = CpuLimiter::unlimited();
        limiter.begin_slice();
        limiter.end_slice();
        assert!(!limiter.sample_over_budget());
    }

    #[tokio::test]
    async fn a_whole_core_bypasses_the_limiter() {
        let limiter = CpuLimiter::new(1.0);
        limiter.begin_slice();
        tokio::time::sleep(Duration::from_millis(150)).await;
        limiter.end_slice();
        assert!(!limiter.sample_over_budget());
    }

    #[tokio::test]
    async fn a_share_throttles_only_after_its_burst() {
        let limiter = CpuLimiter::new(0.5);
        limiter.begin_slice();
        tokio::time::sleep(Duration::from_millis(80)).await;
        limiter.end_slice();
        assert!(!limiter.sample_over_budget());
        limiter.begin_slice();
        tokio::time::sleep(Duration::from_millis(80)).await;
        limiter.end_slice();
        assert!(limiter.sample_over_budget());
    }

    #[tokio::test]
    async fn waiting_refills_at_the_share_rate() {
        let limiter = CpuLimiter::new(0.5);
        limiter.begin_slice();
        tokio::time::sleep(Duration::from_millis(120)).await;
        limiter.end_slice();
        assert!(limiter.sample_over_budget());
        let started = Instant::now();
        limiter.wait_until_available().await;
        let waited = started.elapsed();
        assert!(waited >= Duration::from_millis(15), "{waited:?}");
        assert!(waited < Duration::from_millis(500), "{waited:?}");
        assert!(!limiter.sample_over_budget());
    }

    #[tokio::test]
    async fn sampling_charges_an_unfinished_long_poll() {
        let limiter = CpuLimiter::new(0.2);
        limiter.begin_slice();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(limiter.sample_over_budget());
    }
}
