// Desktop-only projection. Never retain request bodies, grants or native resource IDs.
use crate::protocol::{now, Policy};
use serde::Serialize;
use std::collections::VecDeque;

#[derive(Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Phase {
    #[default]
    Unpaired,
    Connecting,
    Pending,
    Online,
    Reconnecting,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Access {
    enabled: bool,
    folder_bound: bool,
    calendar_bound: bool,
    file_search: bool,
    file_read: bool,
    search: bool,
    report_read: bool,
    calendar_read: bool,
    calendar_write: bool,
}

#[derive(Serialize)]
struct Activity {
    time: u64,
    kind: &'static str,
    label: &'static str,
    detail: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    phase: Phase,
    connected_at: Option<u64>,
    last_received_at: Option<u64>,
    synced_at: Option<u64>,
    policy: Option<Access>,
    #[serde(skip)]
    bound_ids: Vec<String>,
    activity: VecDeque<Activity>,
}
impl Connection {
    fn record(&mut self, kind: &'static str, label: &'static str, detail: String) {
        self.activity.push_front(Activity {
            time: now(),
            kind,
            label,
            detail,
        });
        self.activity.truncate(50);
    }
    pub fn connecting(&mut self, reason: &'static str) {
        self.phase = Phase::Connecting;
        self.connected_at = None;
        self.policy = None;
        self.record("connection", reason, String::new());
    }
    pub fn pending(&mut self) {
        if self.phase != Phase::Pending {
            self.record("connection", "等待确认配对", String::new());
        }
        self.phase = Phase::Pending;
    }
    pub fn received(&mut self) {
        self.last_received_at = Some(now());
    }
    pub fn offline(&mut self, reason: &'static str) {
        if self.phase != Phase::Reconnecting {
            self.record("connection", reason, String::new());
        }
        self.phase = Phase::Reconnecting;
        self.connected_at = None;
        self.policy = None;
    }
    pub fn bound(&self, id: &str) -> bool {
        self.bound_ids.iter().any(|v| v == id)
    }
    pub fn synced(&mut self, p: &Policy) {
        if self.phase == Phase::Pending {
            self.record("connection", "已确认配对", String::new());
        }
        if self.phase != Phase::Online {
            self.connected_at = Some(now());
            self.record("connection", "已连接服务端", String::new());
        }
        self.phase = Phase::Online;
        self.synced_at = Some(now());
        self.record("policy", "策略已同步", format!("v{}", p.revision));
        self.bound_ids = p.root_id.iter().chain(&p.root_ids).cloned().collect();
        let folder_bound = !self.bound_ids.is_empty();
        let calendar_bound = p.calendar_id.is_some();
        self.policy = Some(Access {
            enabled: p.enabled,
            folder_bound,
            calendar_bound,
            file_search: folder_bound && p.file_search,
            file_read: folder_bound && p.file_read,
            search: folder_bound && p.search && p.report_read.unwrap_or(true),
            report_read: folder_bound && p.report_read.unwrap_or(true),
            calendar_read: calendar_bound && p.calendar_read,
            calendar_write: calendar_bound && p.calendar_write,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn connection_tracks_live_policy_across_resync_and_disconnect() {
        let mut c = Connection::default();
        let mut p: Policy =
            serde_json::from_value(json!({"type":"policy","deviceId":"mac","revision":8,
            "rootId":"private-root", "fileSearch":true, "calendarRead":true, "enabled":false,
            "syncId":"secret","grants":[]}))
            .unwrap();
        c.pending();
        c.pending();
        assert_eq!(c.activity.len(), 1);
        c.received();
        c.synced(&p);
        assert_eq!(c.activity[2].label, "已确认配对");
        assert_eq!(json!(c)["policy"]["folderBound"], true);
        assert_eq!(json!(c)["policy"]["calendarRead"], false);
        let since = c.connected_at.unwrap();
        p.revision += 1;
        p.root_id = None;
        p.calendar_id = Some("private-calendar".into());
        c.synced(&p);
        assert_eq!(c.connected_at, Some(since));
        assert_eq!(json!(c)["policy"]["calendarRead"], true);
        assert_eq!(json!(c)["policy"]["fileSearch"], false);
        assert!(!json!(c).to_string().contains("private"));
        assert!(!json!(c).to_string().contains("secret"));
        c.offline("离线");
        c.offline("离线");
        assert_eq!(c.activity.len(), 6);
        assert!(c.last_received_at.is_some() && c.connected_at.is_none() && c.policy.is_none());
        assert_eq!(json!(c)["phase"], "reconnecting");
    }

    #[test]
    fn activity_is_bounded_and_only_contains_known_labels() {
        let mut c = Connection::default();
        for _ in 0..60 {
            c.connecting("正在连接");
            c.offline("离线");
        }
        assert_eq!(c.activity.len(), 50);
        assert_eq!(c.activity[0].label, "离线");
        assert!(c.activity.iter().all(|a| a.kind == "connection"));
    }
}
