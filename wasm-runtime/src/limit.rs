//! Weighted CPU sharing among Wasm guests inside one shared sidecar process.
//!
//! A cgroup quota belongs to the whole sidecar, so guests are weighed here.
//! Each guest's `cpus` is a weight, not a cap: a lone guest runs a whole core,
//! and when guests want more CPU than the sidecar gets they split it by weight.
//! Guest polls are charged wall time against a per-guest duty token bucket.
//! Every control window measures each guest's real CPU time on its worker
//! thread and compares it with its weighted share of what all demanding guests
//! actually received, lowering or raising the guest's duty rate to match.
//! Measuring CPU time rather than wall time matters because a cgroup weight
//! slows a worker thread down instead of stopping it.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// A guest may bank this much full-core execution before its duty rate applies.
const BURST_SECONDS: f64 = 0.1;
const CONTROL_WINDOW: Duration = Duration::from_millis(50);
// Fraction of its share a guest may differ from before its duty rate moves.
const MARGIN: f64 = 0.05;
// A guest near its share still tests for spare CPU, so idle cores are taken.
const PROBE_STEP: f64 = 0.04;
const MIN_RATE: f64 = 0.005;
const MIN_SLEEP: Duration = Duration::from_millis(1);
const MAX_SLEEP: Duration = Duration::from_millis(10);
// A guest has to have demanded CPU for this part of a window before its rate
// moves; shorter bursts are too noisy to judge.
const MIN_DEMAND_FRACTION: f64 = 0.1;

struct Guest {
    weight: f64,
    // Duty rate: the fraction of wall time the guest may execute guest code.
    rate: f64,
    tokens: f64,
    last_refill: Instant,
    slice: Option<SliceMark>,
    demanding: bool,
    demand_since: Option<Instant>,
    window_demand: f64,
    window_cpu: f64,
    yielded: bool,
}

#[derive(Clone, Copy)]
struct SliceMark {
    wall: Instant,
    cpu: Option<Duration>,
}

impl Guest {
    fn new(weight: f64, now: Instant) -> Self {
        Self {
            weight: weight.max(f64::EPSILON),
            rate: 1.0,
            tokens: capacity(1.0),
            last_refill: now,
            slice: None,
            demanding: false,
            demand_since: None,
            window_demand: 0.0,
            window_cpu: 0.0,
            yielded: false,
        }
    }
}

fn capacity(rate: f64) -> f64 {
    rate * BURST_SECONDS
}

struct PoolState {
    guests: HashMap<u64, Guest>,
    next_id: u64,
    window_start: Instant,
}

pub struct CpuPool {
    state: Mutex<PoolState>,
}

// Non-owning reference to one guest, cheap to clone into callbacks and futures.
#[derive(Clone)]
pub struct CpuGuest {
    pool: Arc<CpuPool>,
    id: u64,
}

// Owns the guest's registration; dropping it removes the guest from the pool.
pub struct CpuShare {
    guest: CpuGuest,
}

impl CpuPool {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(PoolState {
                guests: HashMap::new(),
                next_id: 1,
                window_start: Instant::now(),
            }),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, PoolState> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }
}

impl CpuShare {
    pub fn register(pool: &Arc<CpuPool>, cpus: f64) -> Self {
        let now = Instant::now();
        let mut state = pool.lock();
        let id = state.next_id;
        state.next_id += 1;
        state.guests.insert(id, Guest::new(cpus, now));
        Self {
            guest: CpuGuest {
                pool: pool.clone(),
                id,
            },
        }
    }

    pub fn guest(&self) -> CpuGuest {
        self.guest.clone()
    }
}

impl Drop for CpuShare {
    fn drop(&mut self) {
        let mut state = self.guest.pool.lock();
        state.guests.remove(&self.guest.id);
    }
}

impl CpuGuest {
    pub fn guard(&self) -> DemandGuard {
        let now = Instant::now();
        {
            let mut state = self.pool.lock();
            maybe_adapt(&mut state, now);
            if let Some(guest) = state.guests.get_mut(&self.id) {
                refill(guest, now);
                set_demand(guest, now, true);
            }
        }
        DemandGuard {
            guest: self.clone(),
        }
    }

    pub fn begin_slice(&self) {
        let now = Instant::now();
        let mut state = self.pool.lock();
        maybe_adapt(&mut state, now);
        if let Some(guest) = state.guests.get_mut(&self.id) {
            refill(guest, now);
            guest.yielded = false;
            guest.slice = Some(mark(now));
            set_demand(guest, now, true);
        }
    }

    pub fn end_slice(&self, pending: bool) {
        let now = Instant::now();
        let mut state = self.pool.lock();
        if let Some(guest) = state.guests.get_mut(&self.id) {
            charge_slice(guest, now);
            guest.slice = None;
            if pending && guest.yielded {
                set_demand(guest, now, true);
            } else {
                set_demand(guest, now, false);
                guest.yielded = false;
            }
        }
        maybe_adapt(&mut state, now);
    }

    // Called from the epoch callback while guest code runs. Returns true when
    // the guest used up its duty and should yield until its share refills.
    pub fn sample_over_budget(&self) -> bool {
        let now = Instant::now();
        let mut state = self.pool.lock();
        let throttled = {
            let Some(guest) = state.guests.get_mut(&self.id) else {
                return false;
            };
            refill(guest, now);
            charge_slice(guest, now);
            if guest.rate >= 1.0 {
                guest.tokens = capacity(guest.rate);
                false
            } else {
                guest.tokens <= 0.0
            }
        };
        if throttled && let Some(guest) = state.guests.get_mut(&self.id) {
            guest.yielded = true;
        }
        maybe_adapt(&mut state, now);
        throttled
    }

    pub async fn wait_for_tokens(&self) {
        loop {
            let wait = {
                let now = Instant::now();
                let mut state = self.pool.lock();
                maybe_adapt(&mut state, now);
                let Some(guest) = state.guests.get_mut(&self.id) else {
                    return;
                };
                refill(guest, now);
                if guest.rate >= 1.0 {
                    guest.tokens = capacity(guest.rate);
                    return;
                }
                if guest.tokens > 0.0 {
                    return;
                }
                let seconds = -guest.tokens / guest.rate;
                Duration::from_secs_f64(seconds).clamp(MIN_SLEEP, MAX_SLEEP)
            };
            tokio::time::sleep(wait).await;
        }
    }

    fn release(&self) {
        let now = Instant::now();
        let mut state = self.pool.lock();
        if let Some(guest) = state.guests.get_mut(&self.id) {
            if guest.slice.is_some() {
                charge_slice(guest, now);
            }
            guest.slice = None;
            guest.yielded = false;
            set_demand(guest, now, false);
        }
    }
}

pub struct DemandGuard {
    guest: CpuGuest,
}

impl Drop for DemandGuard {
    fn drop(&mut self) {
        self.guest.release();
    }
}

fn mark(now: Instant) -> SliceMark {
    SliceMark {
        wall: now,
        cpu: thread_cpu(),
    }
}

// Charges the wall time since the last slice mark against the duty bucket and
// the thread's CPU time against the fairness window. Must run on the guest's
// own thread, since the CPU clock is per thread.
fn charge_slice(guest: &mut Guest, now: Instant) {
    let Some(slice) = guest.slice else {
        return;
    };
    let wall = now.saturating_duration_since(slice.wall).as_secs_f64();
    let cpu_now = thread_cpu();
    let cpu = match (slice.cpu, cpu_now) {
        (Some(before), Some(after)) if after >= before => (after - before).as_secs_f64(),
        _ => wall,
    };
    guest.slice = Some(SliceMark {
        wall: now,
        cpu: cpu_now,
    });
    guest.window_cpu += cpu;
    charge_wall(guest, now, wall);
}

// Wall time spent inside a slice earns at the duty rate and pays for itself.
// Keeping the min at the end lets a full bucket still earn while it runs.
fn charge_wall(guest: &mut Guest, now: Instant, wall: f64) {
    if guest.rate < 1.0 {
        guest.tokens = (guest.tokens + wall * guest.rate - wall).min(capacity(guest.rate));
    }
    guest.last_refill = now;
}

fn refill(guest: &mut Guest, now: Instant) {
    let elapsed = now
        .saturating_duration_since(guest.last_refill)
        .as_secs_f64();
    guest.last_refill = now;
    let cap = capacity(guest.rate);
    guest.tokens = (guest.tokens + elapsed * guest.rate).min(cap);
}

fn set_demand(guest: &mut Guest, now: Instant, demanding: bool) {
    if guest.demanding == demanding {
        return;
    }
    if let Some(since) = guest.demand_since {
        guest.window_demand += now.saturating_duration_since(since).as_secs_f64();
    }
    guest.demanding = demanding;
    guest.demand_since = demanding.then_some(now);
}

fn maybe_adapt(state: &mut PoolState, now: Instant) {
    let window = now.saturating_duration_since(state.window_start);
    if window < CONTROL_WINDOW {
        return;
    }
    let seconds = window.as_secs_f64();
    let ids: Vec<u64> = state.guests.keys().copied().collect();
    let mut weights = Vec::with_capacity(ids.len());
    let mut caps = Vec::with_capacity(ids.len());
    let mut actuals = Vec::with_capacity(ids.len());
    let mut fractions = Vec::with_capacity(ids.len());
    let mut total_cpu = 0.0;
    for &id in &ids {
        let guest = state.guests.get_mut(&id).expect("id came from the map");
        if let Some(slice) = guest.slice {
            // Another thread's slice may be mid-poll; charge its wall time at
            // the old rate without touching its per-thread CPU clock.
            let wall = now.saturating_duration_since(slice.wall).as_secs_f64();
            charge_wall(guest, now, wall);
            guest.slice = Some(SliceMark {
                wall: now,
                cpu: slice.cpu,
            });
        } else {
            refill(guest, now);
        }
        if guest.demanding
            && let Some(since) = guest.demand_since
        {
            guest.window_demand += now.saturating_duration_since(since).as_secs_f64();
            guest.demand_since = Some(now);
        }
        let fraction = (guest.window_demand / seconds).clamp(0.0, 1.0);
        let actual = guest.window_cpu / seconds;
        total_cpu += actual;
        weights.push(guest.weight * fraction);
        caps.push(fraction);
        actuals.push(actual);
        fractions.push(fraction);
    }
    let targets = waterfill(total_cpu, &weights, &caps);
    for (index, &id) in ids.iter().enumerate() {
        let guest = state.guests.get_mut(&id).expect("id came from the map");
        if fractions[index] >= MIN_DEMAND_FRACTION {
            let rate = adjust_rate(guest.rate, actuals[index], targets[index]);
            guest.rate = rate;
        }
        guest.tokens = guest.tokens.min(capacity(guest.rate));
        guest.window_cpu = 0.0;
        guest.window_demand = 0.0;
        if guest.demanding {
            guest.demand_since = Some(now);
        }
    }
    state.window_start = now;
}

// Splits `total` cores across entries by weight, giving each at most its cap.
// Weights or caps that are zero get nothing.
fn waterfill(total: f64, weights: &[f64], caps: &[f64]) -> Vec<f64> {
    let mut out = vec![0.0; weights.len()];
    if total <= 0.0 {
        return out;
    }
    let mut active: Vec<usize> = (0..weights.len())
        .filter(|&i| weights[i] > 0.0 && caps[i] > 0.0)
        .collect();
    let mut remaining = total;
    while !active.is_empty() && remaining > 0.0 {
        let sum: f64 = active.iter().map(|&i| weights[i]).sum();
        if sum <= 0.0 {
            break;
        }
        let capped: Vec<usize> = active
            .iter()
            .copied()
            .filter(|&i| remaining * weights[i] / sum >= caps[i])
            .collect();
        if capped.is_empty() {
            for &i in &active {
                out[i] = remaining * weights[i] / sum;
            }
            break;
        }
        for &i in &capped {
            out[i] = caps[i];
            remaining -= caps[i];
        }
        active.retain(|i| !capped.contains(i));
    }
    out
}

fn adjust_rate(rate: f64, actual: f64, target: f64) -> f64 {
    if target <= 0.0 || actual > target * (1.0 + MARGIN) {
        if actual > 0.0 && target > 0.0 {
            let ratio = (target / actual).clamp(0.25, 1.0);
            return (rate * ratio).clamp(MIN_RATE, 1.0);
        }
        if actual > 0.0 {
            return (rate * 0.5).clamp(MIN_RATE, 1.0);
        }
        return rate;
    }
    if actual < target * (1.0 - MARGIN) {
        let grow = if actual > 1e-6 {
            (target / actual).clamp(1.0, 2.0)
        } else {
            2.0
        };
        return (rate * grow).max(rate + PROBE_STEP).min(1.0);
    }
    (rate + PROBE_STEP).min(1.0)
}

#[cfg(unix)]
fn thread_cpu() -> Option<Duration> {
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: ts points to a valid timespec and the clock id is a constant.
    let ok = unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) } == 0;
    if !ok || ts.tv_sec < 0 || ts.tv_nsec < 0 {
        return None;
    }
    Some(Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32))
}

#[cfg(not(unix))]
fn thread_cpu() -> Option<Duration> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread::sleep;

    fn no_caps(weights: &[f64]) -> Vec<f64> {
        vec![1.0; weights.len()]
    }

    #[test]
    fn waterfill_splits_by_weight_with_a_whole_core_cap() {
        let shares = waterfill(1.0, &[2.0, 1.0], &no_caps(&[2.0, 1.0]));
        assert!((shares[0] - 2.0 / 3.0).abs() < 1e-9, "{shares:?}");
        assert!((shares[1] - 1.0 / 3.0).abs() < 1e-9, "{shares:?}");

        let both = waterfill(2.0, &[2.0, 1.0], &no_caps(&[2.0, 1.0]));
        assert_eq!(both, vec![1.0, 1.0]);

        let skewed = waterfill(1.0, &[0.1, 1.0], &no_caps(&[0.1, 1.0]));
        assert!((skewed[0] - 1.0 / 11.0).abs() < 1e-9, "{skewed:?}");
        assert!((skewed[1] - 10.0 / 11.0).abs() < 1e-9, "{skewed:?}");
    }

    #[test]
    fn waterfill_caps_intermittent_guests_at_their_demand() {
        let shares = waterfill(1.0, &[1.0, 10.0], &[1.0, 0.2]);
        assert!((shares[0] - 0.8).abs() < 1e-9, "{shares:?}");
        assert!((shares[1] - 0.2).abs() < 1e-9, "{shares:?}");
        assert_eq!(waterfill(1.0, &[0.0, 0.0], &[1.0, 1.0]), vec![0.0, 0.0]);
    }

    #[test]
    fn rates_move_toward_the_weighted_share() {
        assert!((adjust_rate(1.0, 0.5, 1.0 / 3.0) - 2.0 / 3.0).abs() < 1e-9);
        assert_eq!(adjust_rate(1.0, 0.5, 2.0 / 3.0), 1.0);
        assert!(adjust_rate(0.2, 0.05, 0.4) > 0.2);
        assert!((adjust_rate(0.2, 0.2, 0.2) - 0.24).abs() < 1e-9);
        assert_eq!(adjust_rate(1.0, 0.0, 0.5), 1.0);
        assert!(adjust_rate(1.0, 0.9, 0.1) < 0.5);
    }

    fn window(
        pool: &CpuPool,
        samples: &[(u64, f64, f64)], // id, cpu seconds, demand seconds
        length: f64,
    ) {
        let now = Instant::now();
        let mut state = pool.lock();
        let start = now - Duration::from_secs_f64(length);
        state.window_start = start;
        for &(id, cpu, demand) in samples {
            let guest = state.guests.get_mut(&id).unwrap();
            guest.window_cpu = cpu;
            guest.window_demand = demand;
            guest.demand_since = if demand >= length { Some(start) } else { None };
            guest.demanding = demand > 0.0;
        }
        maybe_adapt(&mut state, now);
    }

    #[test]
    fn a_constrained_pair_splits_by_weight() {
        let pool = CpuPool::new();
        let heavy = CpuShare::register(&pool, 0.8);
        let light = CpuShare::register(&pool, 0.4);
        let length = 0.05;
        // Both threads run flat out; the kernel gives each half of one core.
        window(
            &pool,
            &[
                (heavy.guest.id, 0.025, length),
                (light.guest.id, 0.025, length),
            ],
            length,
        );
        let rates = {
            let state = pool.lock();
            (
                state.guests[&heavy.guest.id].rate,
                state.guests[&light.guest.id].rate,
            )
        };
        assert_eq!(rates.0, 1.0);
        assert!((rates.1 - 2.0 / 3.0).abs() < 1e-9, "{rates:?}");
        // The heavy guest can never be held below a whole core.
        window(
            &pool,
            &[
                (heavy.guest.id, 0.025, length),
                (light.guest.id, 0.025, length),
            ],
            length,
        );
        let state = pool.lock();
        assert_eq!(state.guests[&heavy.guest.id].rate, 1.0);
    }

    #[test]
    fn a_lone_guest_keeps_a_whole_core() {
        let pool = CpuPool::new();
        let share = CpuShare::register(&pool, 0.1);
        let length = 0.05;
        for actual in [0.05, 0.5, 1.0] {
            window(&pool, &[(share.guest.id, actual * length, length)], length);
            let state = pool.lock();
            assert_eq!(state.guests[&share.guest.id].rate, 1.0);
        }
    }

    #[test]
    fn a_single_guest_is_never_throttled() {
        let pool = CpuPool::new();
        let share = CpuShare::register(&pool, 0.1);
        let guest = share.guest();
        let guard = guest.guard();
        guest.begin_slice();
        sleep(Duration::from_millis(20));
        assert!(!guest.sample_over_budget());
        guest.end_slice(false);
        drop(guard);
        let state = pool.lock();
        assert_eq!(state.guests[&guest.id].rate, 1.0);
    }

    #[test]
    fn registers_and_removes_guests() {
        let pool = CpuPool::new();
        let share = CpuShare::register(&pool, 1.0);
        let id = share.guest().id;
        assert!(pool.lock().guests.contains_key(&id));
        drop(share);
        assert!(!pool.lock().guests.contains_key(&id));
    }
}
