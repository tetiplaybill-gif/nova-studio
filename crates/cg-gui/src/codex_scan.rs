//! Codex rollout token accounting, ported from CodexBar's `CostUsageScanner` (MIT).
//!
//! Codex writes cumulative `total_token_usage` snapshots plus a per-turn `last_token_usage`.
//! Summing either naively over-counts: a resumed or paginated session starts a new file whose
//! first snapshot already contains all earlier usage, a fork copies its parent's counter, and
//! some sessions re-emit or interleave snapshots. The rules below follow CodexBar:
//!
//! * The opening snapshot of a file is inherited history; only its `last` increment is new.
//! * A fork subtracts the parent's counted totals at the fork time (unresolved parent = skip).
//! * Exact re-emissions and stale regressions are ignored; a drop below the high watermark
//!   latches "interleaved" mode, after which growth is contained so gaps are never re-counted.
//! * The same session found in more than one file (e.g. `sessions` and `archived_sessions`)
//!   is counted once.

use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Totals {
    pub input: u64,
    pub cached: u64,
    pub output: u64,
}

impl Totals {
    fn is_zero(&self) -> bool {
        self.input == 0 && self.cached == 0 && self.output == 0
    }
    fn at_least(&self, o: &Totals) -> bool {
        self.input >= o.input && self.cached >= o.cached && self.output >= o.output
    }
    fn at_most(&self, o: &Totals) -> bool {
        self.input <= o.input && self.cached <= o.cached && self.output <= o.output
    }
    fn add(&self, o: &Totals) -> Totals {
        Totals {
            input: self.input + o.input,
            cached: self.cached + o.cached,
            output: self.output + o.output,
        }
    }
    fn sub_sat(&self, o: &Totals) -> Totals {
        Totals {
            input: self.input.saturating_sub(o.input),
            cached: self.cached.saturating_sub(o.cached),
            output: self.output.saturating_sub(o.output),
        }
    }
    fn min(&self, o: &Totals) -> Totals {
        Totals {
            input: self.input.min(o.input),
            cached: self.cached.min(o.cached),
            output: self.output.min(o.output),
        }
    }
    fn max(&self, o: &Totals) -> Totals {
        Totals {
            input: self.input.max(o.input),
            cached: self.cached.max(o.cached),
            output: self.output.max(o.output),
        }
    }
    fn sum(&self) -> u64 {
        self.input + self.cached + self.output
    }
}

/// One counted usage increment.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub timestamp: String,
    pub model: String,
    pub delta: Totals,
    pub session: Option<String>,
}

fn n(v: Option<&Value>) -> u64 {
    v.and_then(|x| x.as_u64().or_else(|| x.as_f64().map(|f| f.max(0.0) as u64)))
        .unwrap_or(0)
}

fn totals(v: Option<&Value>) -> Option<Totals> {
    let v = v.filter(|v| v.is_object())?;
    Some(Totals {
        input: n(v.get("input_tokens")),
        cached: n(v.get("cached_input_tokens")).max(n(v.get("cache_read_input_tokens"))),
        output: n(v.get("output_tokens")),
    })
}

fn nonempty(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Total-delta from `from` (zero when absent) to `to`, clamped per component.
fn total_delta(from: Option<&Totals>, to: &Totals) -> Totals {
    to.sub_sat(&from.copied().unwrap_or_default())
}

fn divergent_delta(raw: Option<&Totals>, counted: Option<&Totals>, cur: &Totals) -> Totals {
    let raw = raw.copied().unwrap_or_default();
    let counted = counted.copied().unwrap_or_default();
    let c = |r: u64, k: u64, x: u64| if x >= r { x - r } else { x.saturating_sub(k) };
    Totals {
        input: c(raw.input, counted.input, cur.input),
        cached: c(raw.cached, counted.cached, cur.cached),
        output: c(raw.output, counted.output, cur.output),
    }
}

fn contained_delta(water: Option<&Totals>, counted: Option<&Totals>, cur: &Totals) -> Totals {
    let w = water.copied().unwrap_or_default();
    let k = counted.copied().unwrap_or_default();
    let c = |w: u64, k: u64, x: u64| {
        if x >= w {
            x.saturating_sub(w.max(k))
        } else {
            x.saturating_sub(k)
        }
    };
    Totals {
        input: c(w.input, k.input, cur.input),
        cached: c(w.cached, k.cached, cur.cached),
        output: c(w.output, k.output, cur.output),
    }
}

fn post_latch_delta(
    water: Option<&Totals>,
    counted: Option<&Totals>,
    cur: &Totals,
    last: Option<&Totals>,
) -> Totals {
    let contained = contained_delta(water, counted, cur);
    match last {
        Some(l) => l.min(&contained),
        None => contained,
    }
}

/// Mirrors tokscale/CodexBar: a cumulative snapshot that regressed by roughly one recent
/// increment is stale, not a second lineage or a reset.
fn looks_stale(cur: &Totals, prev: &Totals, last: &Totals) -> bool {
    if !(cur.input < prev.input || cur.cached < prev.cached || cur.output < prev.output) {
        return false;
    }
    let (p, c, l) = (prev.sum(), cur.sum(), last.sum());
    if p == 0 || c == 0 || l == 0 {
        return false;
    }
    c * 100 >= p * 98 || c + l * 2 >= p
}

fn prefer_total_delta(
    raw: Option<&Totals>,
    cur: &Totals,
    total_d: &Totals,
    last_d: &Totals,
    divergent: bool,
) -> bool {
    match raw {
        Some(raw) if !divergent => cur.at_least(raw) && total_d.at_most(last_d),
        _ => false,
    }
}

#[derive(Default, Clone)]
struct Tracker {
    watermark: Option<Totals>,
    seen: Vec<Totals>,
    interleaved: bool,
}

impl Tracker {
    fn is_seen(&self, t: &Totals) -> bool {
        self.seen.contains(t)
    }
    fn latch_if_below(&mut self, t: &Totals) {
        if let Some(w) = self.watermark {
            if t.input < w.input || t.cached < w.cached || t.output < w.output {
                self.interleaved = true;
            }
        }
    }
    fn commit(&mut self, t: &Totals) {
        self.raise(t);
        if !self.seen.contains(t) {
            self.seen.push(*t);
            if self.seen.len() > 64 {
                self.seen.remove(0);
            }
        }
    }
    fn raise(&mut self, t: &Totals) {
        self.watermark = Some(match self.watermark {
            Some(w) => w.max(t),
            None => *t,
        });
    }
}

/// Per-file accounting state. `apply` returns the counted increment for one token_count event.
#[derive(Default, Clone)]
struct Accounting {
    counted: Option<Totals>,
    raw_baseline: Option<Totals>,
    divergent: bool,
    tracker: Tracker,
    forked: bool,
    inherited: Option<Totals>,
    remaining_inherited: Option<Totals>,
}

impl Accounting {
    fn adjusted_last(&mut self, raw: &Totals) -> Totals {
        let Some(mut rem) = self.remaining_inherited else {
            return *raw;
        };
        let adj = raw.sub_sat(&rem);
        rem = rem.sub_sat(raw);
        self.remaining_inherited = if rem.is_zero() { None } else { Some(rem) };
        adj
    }

    fn commit_delta(&mut self, d: Totals, raw_baseline: Totals) -> Totals {
        let next = self.counted.unwrap_or_default().add(&d);
        self.counted = Some(next);
        self.raw_baseline = Some(raw_baseline);
        if raw_baseline != next {
            self.divergent = true;
        }
        d
    }

    fn totals_derived(&self, water: Option<&Totals>, cur: &Totals) -> Totals {
        if self.tracker.interleaved {
            contained_delta(water, self.counted.as_ref(), cur)
        } else if self.divergent {
            divergent_delta(water, self.counted.as_ref(), cur)
        } else {
            total_delta(water, cur)
        }
    }

    /// Mirrors `handleTokenCount` in CodexBar's parser (without the request-ledger mirrors).
    fn apply(&mut self, total: Option<Totals>, last: Option<Totals>) -> Option<Totals> {
        let adjusted_total = total.map(|t| match self.inherited {
            Some(inh) => t.sub_sat(&inh),
            None => t,
        });
        if let Some(at) = adjusted_total {
            if self.tracker.is_seen(&at) {
                return None;
            }
            if let Some(prev) = self.tracker.watermark.or(self.raw_baseline) {
                if looks_stale(&at, &prev, &last.unwrap_or_default()) {
                    return None;
                }
            }
            self.tracker.latch_if_below(&at);
        }
        let water = self.tracker.watermark.or(self.raw_baseline);
        let delta = if let (Some(cur), true) = (adjusted_total, self.forked) {
            let d = if self.tracker.interleaved {
                let adj_last = last.map(|l| self.adjusted_last(&l));
                post_latch_delta(
                    water.as_ref(),
                    self.counted.as_ref(),
                    &cur,
                    adj_last.as_ref(),
                )
            } else {
                self.totals_derived(water.as_ref(), &cur)
            };
            self.remaining_inherited = None;
            self.commit_delta(d, cur)
        } else if let Some(raw_last) = last {
            let had_remaining = self.remaining_inherited.is_some();
            let mut d = self.adjusted_last(&raw_last);
            if let Some(cur) = adjusted_total {
                if self.tracker.interleaved {
                    d = post_latch_delta(water.as_ref(), self.counted.as_ref(), &cur, Some(&d));
                    self.remaining_inherited = None;
                } else {
                    let td = total_delta(water.as_ref(), &cur);
                    if !had_remaining
                        && prefer_total_delta(water.as_ref(), &cur, &td, &raw_last, self.divergent)
                    {
                        d = td;
                        self.remaining_inherited = None;
                    }
                }
                self.commit_delta(d, cur)
            } else {
                let next = self.counted.unwrap_or_default().add(&d);
                self.counted = Some(next);
                self.raw_baseline = Some(next);
                self.tracker.raise(&next);
                d
            }
        } else if let Some(cur) = adjusted_total {
            let d = self.totals_derived(water.as_ref(), &cur);
            self.remaining_inherited = None;
            self.commit_delta(d, cur)
        } else {
            return None;
        };
        if let Some(at) = adjusted_total {
            self.tracker.commit(&at);
        }
        Some(delta)
    }
}

/// CodexBar's parent-snapshot accumulator: counted totals of a session up to a point in time,
/// keeping the counter's inherited origin (first `total - last`) so a fork child can subtract it.
#[derive(Default)]
struct SnapshotAccumulator {
    counted: Option<Totals>,
    raw_baseline: Option<Totals>,
    divergent: bool,
    tracker: Tracker,
}

impl SnapshotAccumulator {
    fn apply(&mut self, last: Option<Totals>, total: Option<Totals>) {
        if self.counted.is_none() {
            if let (Some(t), Some(l)) = (total, last) {
                self.counted = Some(total_delta(Some(&l), &t));
            }
        }
        let base = self.counted.unwrap_or_default();
        if let Some(t) = total {
            if self.tracker.is_seen(&t) {
                return;
            }
            if let Some(prev) = self.tracker.watermark.or(self.raw_baseline) {
                if looks_stale(&t, &prev, &last.unwrap_or_default()) {
                    return;
                }
            }
            self.tracker.latch_if_below(&t);
        }
        let water = self.tracker.watermark.or(self.raw_baseline);
        if let Some(l) = last {
            if let Some(t) = total {
                let mut d = l;
                if self.tracker.interleaved {
                    d = post_latch_delta(water.as_ref(), self.counted.as_ref(), &t, Some(&l));
                } else {
                    let td = total_delta(water.as_ref(), &t);
                    if prefer_total_delta(water.as_ref(), &t, &td, &l, self.divergent) {
                        d = td;
                    }
                }
                let next = base.add(&d);
                self.counted = Some(next);
                self.raw_baseline = Some(t);
                if t != next {
                    self.divergent = true;
                }
                self.tracker.commit(&t);
                return;
            }
            let next = base.add(&l);
            self.counted = Some(next);
            self.raw_baseline = Some(next);
            self.tracker.raise(&next);
            return;
        }
        if let Some(t) = total {
            let d = if self.tracker.interleaved {
                contained_delta(water.as_ref(), self.counted.as_ref(), &t)
            } else if self.divergent {
                divergent_delta(water.as_ref(), self.counted.as_ref(), &t)
            } else {
                total_delta(water.as_ref(), &t)
            };
            let next = base.add(&d);
            self.counted = Some(next);
            self.raw_baseline = Some(t);
            if t != next {
                self.divergent = true;
            }
            self.tracker.commit(&t);
        }
    }
}

#[derive(Default, Clone, Debug)]
struct Meta {
    id: Option<String>,
    forked_from: Option<String>,
    fork_ts: Option<String>,
    history_base: Option<String>,
}

enum Event {
    Meta(Meta),
    Model(String),
    Tokens {
        ts: String,
        model: Option<String>,
        total: Option<Totals>,
        last: Option<Totals>,
    },
}

fn parse_line(line: &str) -> Option<Event> {
    let is_ctx = line.contains("\"turn_context\"");
    let is_meta = line.contains("\"session_meta\"");
    if !is_ctx && !is_meta && !line.contains("\"token_count\"") {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    let kind = v.get("type").and_then(Value::as_str)?;
    let payload = v.get("payload");
    match kind {
        "session_meta" => {
            let p = payload?;
            let hb = p.get("history_base").or_else(|| p.get("historyBase"));
            Some(Event::Meta(Meta {
                id: nonempty(p.get("id")).or_else(|| nonempty(p.get("session_id"))),
                forked_from: [
                    "forked_from_id",
                    "forkedFromId",
                    "parent_session_id",
                    "parentSessionId",
                ]
                .iter()
                .find_map(|k| nonempty(p.get(*k))),
                fork_ts: nonempty(p.get("timestamp")).or_else(|| nonempty(v.get("timestamp"))),
                history_base: hb.and_then(|h| {
                    nonempty(h.get("thread_id")).or_else(|| nonempty(h.get("threadId")))
                }),
            }))
        }
        "turn_context" => {
            let p = payload?;
            ["model", "model_name"]
                .iter()
                .find_map(|k| nonempty(p.get(*k)))
                .map(Event::Model)
        }
        "event_msg" => {
            let p = payload?;
            if p.get("type").and_then(Value::as_str) != Some("token_count") {
                return None;
            }
            let info = p.get("info").filter(|i| !i.is_null())?;
            let total = totals(info.get("total_token_usage"));
            let last = totals(info.get("last_token_usage"));
            if total.is_none() && last.is_none() {
                return None;
            }
            Some(Event::Tokens {
                ts: nonempty(v.get("timestamp"))?,
                model: nonempty(info.get("model")).or_else(|| nonempty(info.get("model_name"))),
                total,
                last,
            })
        }
        _ => None,
    }
}

fn read_events(path: &Path) -> Vec<Event> {
    let Ok(f) = std::fs::File::open(path) else {
        return Vec::new();
    };
    BufReader::new(f)
        .lines()
        .map_while(Result::ok)
        .filter_map(|l| parse_line(&l))
        .collect()
}

fn leaf_meta(events: &[Event]) -> Meta {
    events
        .iter()
        .find_map(|e| match e {
            Event::Meta(m) => Some(m.clone()),
            _ => None,
        })
        .unwrap_or_default()
}

/// Session id from a rollout file name: `rollout-<date>T<time>-<uuid>.jsonl`.
fn id_from_name(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    if stem.len() < 36 {
        return None;
    }
    let id = &stem[stem.len() - 36..];
    (id.chars().filter(|c| *c == '-').count() == 4).then(|| id.to_string())
}

fn walk(root: &Path, out: &mut Vec<(PathBuf, u64, SystemTime)>, depth: u32) {
    if depth > 8 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for e in entries.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        let p = e.path();
        if ft.is_dir() {
            walk(&p, out, depth + 1);
        } else if ft.is_file() && p.extension().is_some_and(|x| x == "jsonl") {
            if let Ok(m) = e.metadata() {
                out.push((p, m.len(), m.modified().unwrap_or(SystemTime::UNIX_EPOCH)));
            }
        }
    }
}

struct Index {
    /// session id -> largest file holding it
    by_id: HashMap<String, PathBuf>,
}

impl Index {
    fn parent_baseline(&self, parent: &str, at: &str, depth: u32) -> Option<Totals> {
        if depth > 8 {
            return None;
        }
        let path = self.by_id.get(parent)?;
        let events = read_events(path);
        let meta = leaf_meta(&events);
        // A parent that is itself a fork starts from its own parent's counter.
        let mut acc = SnapshotAccumulator::default();
        if let Some(gp) = meta.forked_from.as_deref() {
            if let Some(base) =
                self.parent_baseline(gp, meta.fork_ts.as_deref().unwrap_or(""), depth + 1)
            {
                acc.counted = Some(base);
                acc.raw_baseline = Some(base);
                acc.tracker.raise(&base);
            }
        }
        for e in &events {
            if let Event::Tokens {
                ts, total, last, ..
            } = e
            {
                if !at.is_empty() && ts.as_str() > at {
                    break;
                }
                acc.apply(*last, *total);
            }
        }
        Some(acc.counted.unwrap_or_default())
    }
}

/// Scan Codex rollouts under `roots`; files modified before `since` are skipped
/// (they may still be read as fork parents). Returns counted rows and whether any logs exist.
pub fn scan(roots: &[PathBuf], since: SystemTime) -> (Vec<Row>, bool) {
    let mut all = Vec::new();
    for r in roots {
        walk(r, &mut all, 0);
    }
    let has_logs = !all.is_empty();
    // One file per session: keep the largest copy.
    let mut by_id: HashMap<String, (PathBuf, u64, SystemTime)> = HashMap::new();
    let mut anonymous = Vec::new();
    for (p, len, m) in all {
        match id_from_name(&p) {
            Some(id) => {
                let keep = by_id.get(&id).is_none_or(|(_, l, _)| len > *l);
                if keep {
                    by_id.insert(id, (p, len, m));
                }
            }
            None => anonymous.push((p, len, m)),
        }
    }
    let index = Index {
        by_id: by_id
            .iter()
            .map(|(k, (p, _, _))| (k.clone(), p.clone()))
            .collect(),
    };
    let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut rows = Vec::new();
    let files = by_id
        .into_values()
        .chain(anonymous)
        .filter(|(_, _, m)| *m >= since);
    for (path, _, _) in files {
        let events = read_events(&path);
        let meta = leaf_meta(&events);
        if let Some(id) = meta.id.clone().or_else(|| id_from_name(&path)) {
            if !seen_ids.insert(id) {
                continue;
            }
        }
        let mut acc = Accounting::default();
        let mut resolved = true;
        if let Some(parent) = meta.forked_from.as_deref() {
            acc.forked = true;
            match index.parent_baseline(parent, meta.fork_ts.as_deref().unwrap_or(""), 0) {
                Some(base) => {
                    acc.inherited = Some(base);
                    acc.remaining_inherited = Some(base);
                }
                None => resolved = false,
            }
        }
        if !resolved {
            // CodexBar waits for the parent rather than billing inherited usage twice.
            continue;
        }
        let mut model: Option<String> = None;
        let mut first_tokens = true;
        for e in &events {
            match e {
                Event::Meta(_) => {}
                Event::Model(m) => model = Some(m.clone()),
                Event::Tokens {
                    ts,
                    model: m,
                    total,
                    last,
                } => {
                    if first_tokens {
                        first_tokens = false;
                        // A forked subagent with its own (smaller) counter is independent.
                        if let (Some(t), Some(inh)) = (total, acc.inherited) {
                            if !t.at_least(&inh) {
                                acc.forked = false;
                                acc.inherited = None;
                                acc.remaining_inherited = None;
                            }
                        }
                        // Paginated rollouts continue the counter in a new file: raise the
                        // inherited baseline to the local `total - last` proof.
                        if let (Some(t), Some(l), Some(inh), Some(hb)) =
                            (total, last, acc.inherited, meta.history_base.as_deref())
                        {
                            if Some(hb) != meta.forked_from.as_deref() && t.at_least(l) {
                                let local = t.sub_sat(l);
                                if !local.is_zero() && local.at_least(&inh) && local != inh {
                                    acc.inherited = Some(local);
                                    acc.remaining_inherited = Some(local);
                                }
                            }
                        }
                    }
                    if let Some(d) = acc.apply(*total, *last) {
                        if !d.is_zero() {
                            rows.push(Row {
                                timestamp: ts.clone(),
                                model: model
                                    .clone()
                                    .or_else(|| m.clone())
                                    .unwrap_or_else(|| "gpt-5".into()),
                                delta: d,
                                session: meta.id.clone(),
                            });
                        }
                    }
                }
            }
        }
    }
    rows.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));
    (rows, has_logs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tok(ts: &str, total: (u64, u64, u64), last: (u64, u64, u64)) -> String {
        format!(
            r#"{{"timestamp":"{ts}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{},"cached_input_tokens":{},"output_tokens":{}}},"last_token_usage":{{"input_tokens":{},"cached_input_tokens":{},"output_tokens":{}}}}}}}}}"#,
            total.0, total.1, total.2, last.0, last.1, last.2
        )
    }
    fn meta(id: &str, parent: Option<&str>, ts: &str) -> String {
        match parent {
            Some(p) => format!(
                r#"{{"timestamp":"{ts}","type":"session_meta","payload":{{"id":"{id}","forked_from_id":"{p}","timestamp":"{ts}"}}}}"#
            ),
            None => format!(
                r#"{{"timestamp":"{ts}","type":"session_meta","payload":{{"id":"{id}","timestamp":"{ts}"}}}}"#
            ),
        }
    }
    fn write(dir: &Path, name: &str, lines: &[String]) {
        let mut f = std::fs::File::create(dir.join(name)).unwrap();
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
    }
    fn sum(rows: &[Row]) -> Totals {
        rows.iter().fold(Totals::default(), |a, r| a.add(&r.delta))
    }
    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("codex-scan-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    const A: &str = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const B: &str = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

    #[test]
    fn single_session_counts_each_turn_once() {
        let d = tmp("single");
        write(
            &d,
            &format!("rollout-2026-11-28T10-00-00-{A}.jsonl"),
            &[
                meta(A, None, "2026-11-28T10:00:00Z"),
                tok("2026-11-28T10:01:00Z", (100, 10, 5), (100, 10, 5)),
                tok("2026-11-28T10:01:01Z", (100, 10, 5), (100, 10, 5)), // re-emission
                tok("2026-11-28T10:02:00Z", (300, 50, 20), (200, 40, 15)),
            ],
        );
        let (rows, has) = scan(&[d], SystemTime::UNIX_EPOCH);
        assert!(has);
        assert_eq!(
            sum(&rows),
            Totals {
                input: 300,
                cached: 50,
                output: 20
            }
        );
    }

    #[test]
    fn resumed_file_does_not_recount_history() {
        let d = tmp("resume");
        // A continuation page whose first snapshot carries 1M of earlier usage.
        write(
            &d,
            &format!("rollout-2026-11-28T11-00-00-{A}.jsonl"),
            &[
                meta(A, None, "2026-11-28T11:00:00Z"),
                tok("2026-11-28T11:01:00Z", (1_000_100, 0, 5_010), (100, 0, 10)),
                tok("2026-11-28T11:02:00Z", (1_000_300, 0, 5_030), (200, 0, 20)),
            ],
        );
        let (rows, _) = scan(&[d], SystemTime::UNIX_EPOCH);
        assert_eq!(
            sum(&rows),
            Totals {
                input: 300,
                cached: 0,
                output: 30
            }
        );
    }

    #[test]
    fn fork_subtracts_parent_counter_and_copied_prefix() {
        let d = tmp("fork");
        write(
            &d,
            &format!("rollout-2026-11-28T09-00-00-{A}.jsonl"),
            &[
                meta(A, None, "2026-11-28T09:00:00Z"),
                tok("2026-11-28T09:01:00Z", (500, 0, 50), (500, 0, 50)),
                tok("2026-11-28T09:30:00Z", (900, 0, 90), (400, 0, 40)),
            ],
        );
        // Child forked at 09:10 copies the parent's counter (500/50) then adds its own turns.
        write(
            &d,
            &format!("rollout-2026-11-28T09-10-00-{B}.jsonl"),
            &[
                meta(B, Some(A), "2026-11-28T09:10:00Z"),
                tok("2026-11-28T09:00:30Z", (500, 0, 50), (500, 0, 50)), // copied prefix event
                tok("2026-11-28T09:11:00Z", (700, 0, 70), (200, 0, 20)),
            ],
        );
        let (rows, _) = scan(&[d], SystemTime::UNIX_EPOCH);
        // parent 900/90 + child's own 200/20
        assert_eq!(
            sum(&rows),
            Totals {
                input: 1100,
                cached: 0,
                output: 110
            }
        );
    }

    #[test]
    fn unresolved_fork_parent_is_not_billed() {
        let d = tmp("orphan");
        write(
            &d,
            &format!("rollout-2026-11-28T09-10-00-{B}.jsonl"),
            &[
                meta(B, Some(A), "2026-11-28T09:10:00Z"),
                tok("2026-11-28T09:11:00Z", (700, 0, 70), (200, 0, 20)),
            ],
        );
        let (rows, _) = scan(&[d], SystemTime::UNIX_EPOCH);
        assert!(rows.is_empty());
    }

    #[test]
    fn same_session_in_two_folders_counts_once() {
        let root = tmp("dupe");
        let (s, a) = (root.join("sessions"), root.join("archived_sessions"));
        std::fs::create_dir_all(&s).unwrap();
        std::fs::create_dir_all(&a).unwrap();
        let lines = [
            meta(A, None, "2026-11-28T10:00:00Z"),
            tok("2026-11-28T10:01:00Z", (100, 0, 10), (100, 0, 10)),
        ];
        write(
            &s,
            &format!("rollout-2026-11-28T10-00-00-{A}.jsonl"),
            &lines,
        );
        write(
            &a,
            &format!("rollout-2026-11-28T10-00-00-{A}.jsonl"),
            &lines,
        );
        let (rows, _) = scan(&[s, a], SystemTime::UNIX_EPOCH);
        assert_eq!(
            sum(&rows),
            Totals {
                input: 100,
                cached: 0,
                output: 10
            }
        );
    }

    #[test]
    fn interleaved_lineages_are_contained() {
        let d = tmp("interleave");
        write(
            &d,
            &format!("rollout-2026-11-28T10-00-00-{A}.jsonl"),
            &[
                meta(A, None, "2026-11-28T10:00:00Z"),
                tok("2026-11-28T10:01:00Z", (1000, 0, 100), (1000, 0, 100)),
                tok("2026-11-28T10:02:00Z", (200, 0, 20), (200, 0, 20)), // second lineage, far below
                tok("2026-11-28T10:03:00Z", (1100, 0, 110), (100, 0, 10)), // high lineage grows by 100/10
            ],
        );
        let (rows, _) = scan(&[d], SystemTime::UNIX_EPOCH);
        let t = sum(&rows);
        // Never re-count the 800-token gap between lineages.
        assert!(t.input <= 1300, "{t:?}");
        assert!(t.input >= 1100, "{t:?}");
    }

    #[test]
    fn stale_regression_is_ignored() {
        let d = tmp("stale");
        write(
            &d,
            &format!("rollout-2026-11-28T10-00-00-{A}.jsonl"),
            &[
                meta(A, None, "2026-11-28T10:00:00Z"),
                tok("2026-11-28T10:01:00Z", (1000, 0, 100), (1000, 0, 100)),
                tok("2026-11-28T10:02:00Z", (995, 0, 99), (5, 0, 1)),
                tok("2026-11-28T10:03:00Z", (1200, 0, 120), (200, 0, 20)),
            ],
        );
        let (rows, _) = scan(&[d], SystemTime::UNIX_EPOCH);
        assert_eq!(
            sum(&rows),
            Totals {
                input: 1200,
                cached: 0,
                output: 120
            }
        );
    }
}
