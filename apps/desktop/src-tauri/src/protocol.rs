use crate::folder::{Directory, FileFilter, Filter, Folder, Mode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(test)]
use url::Url;

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
#[cfg(test)]
pub fn endpoint(raw: &str) -> Result<Url, &'static str> {
    let url = Url::parse(raw).map_err(|_| "服务地址无效")?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if url.scheme() != "wss" && !(url.scheme() == "ws" && local)
        || url.path() != "/api/device"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("仅支持 wss://主机/api/device 或本机 ws 地址");
    }
    Ok(url)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    #[serde(rename = "type")]
    pub kind: String,
    pub device_id: String,
    pub revision: u32,
    pub root_id: Option<String>,
    #[serde(default)]
    pub root_ids: Vec<String>,
    pub selectable_root_ids: Option<Vec<String>>,
    #[serde(skip)]
    pub directory_scopes: std::collections::HashSet<String>,
    pub enabled: bool,
    #[serde(default)]
    pub search: bool,
    pub report_read: Option<bool>,
    #[serde(default)]
    pub file_search: bool,
    #[serde(default)]
    pub file_read: bool,
    pub calendar_id: Option<String>,
    #[serde(default)]
    pub calendar_read: bool,
    #[serde(default)]
    pub calendar_write: bool,
    pub sync_id: String,
    grants: Vec<Grant>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grant {
    assistant_id: String,
    tool_id: String,
    choice: String,
    task_id: String,
    call_id: String,
    path_hash: String,
}
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub enum QueryFilter {
    Reports(Filter),
    Files(FileFilter),
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdditionalDirectory {
    pub root_id: String,
    pub path: String,
    pub identity: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileWrite {
    pub mode: String,
    pub text: String,
    pub expected: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Call {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write: Option<FileWrite>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional: Vec<AdditionalDirectory>,
    #[serde(rename = "type")]
    pub kind: String,
    pub device_id: String,
    pub call_id: String,
    pub task_id: String,
    pub assistant_id: String,
    pub attempt: u8,
    pub revision: u32,
    pub root_id: String,
    pub relative_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory: Option<Directory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<QueryFilter>,
    pub tool: String,
    pub version: String,
    pub expires_at: u64,
}
impl Policy {
    pub fn bound(&self, id: &str) -> bool {
        self.root_id.as_deref() == Some(id) || self.root_ids.iter().any(|v| v == id)
    }
    pub fn selectable(&self, id: &str) -> bool {
        self.selectable_root_ids
            .as_ref()
            .is_some_and(|ids| ids.iter().any(|v| v == id))
    }
    pub fn permits(
        &self,
        tool: &str,
        assistant: &str,
        task: &str,
        call: &str,
        resource: &str,
    ) -> bool {
        !self.enabled
            || self.grants.iter().any(|g| {
                g.tool_id == tool
                    && g.assistant_id == assistant
                    && g.path_hash == resource
                    && match g.choice.as_str() {
                        "once" => g.call_id == call && g.task_id == task,
                        "task" => g.task_id == task,
                        "always" => true,
                        _ => false,
                    }
            })
    }
}
impl Call {
    pub fn scope_digest(&self) -> Option<String> {
        let id = self.scope_id.as_ref()?;
        let dir = self.directory.as_ref()?;
        Some(hash(
            format!(
                "{}:{}:{}:{}",
                id, self.assistant_id, self.root_id, dir.identity
            )
            .as_bytes(),
        ))
    }
    pub fn extra_digests(&self) -> Vec<String> {
        let Some(id) = &self.scope_id else {
            return vec![];
        };
        self.additional
            .iter()
            .map(|d| {
                hash(
                    format!("{}:{}:{}:{}", id, self.assistant_id, d.root_id, d.identity).as_bytes(),
                )
            })
            .collect()
    }
    fn directory_allowed(&self, policy: &Policy) -> bool {
        if !self.additional.is_empty()
            && (self.scope_id.is_none()
                || self.directory.is_none()
                || self.additional.len() > 15
                || self
                    .additional
                    .iter()
                    .any(|d| !policy.selectable(&d.root_id))
                || self
                    .extra_digests()
                    .iter()
                    .any(|digest| !policy.directory_scopes.contains(digest)))
        {
            return false;
        }
        match (&self.directory, &self.scope_id) {
            (None, None) => policy.root_id.as_ref() == Some(&self.root_id),
            (Some(_), None) => policy.selectable_root_ids.is_none() && policy.bound(&self.root_id),
            (Some(_), Some(id)) => {
                id.len() == 64
                    && id.bytes().all(|c| c.is_ascii_hexdigit())
                    && policy.selectable(&self.root_id)
                    && self
                        .scope_digest()
                        .is_some_and(|key| policy.directory_scopes.contains(&key))
            }
            _ => false,
        }
    }
    pub fn allowed(&self, policy: &Policy, folder: &Folder) -> bool {
        let valid_id = |id: &str| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        };
        let writing = self.tool == "files.write";
        if writing != self.write.is_some()
            || (writing
                && (self.scope_id.is_none() || self.directory.is_none() || self.attempt != 1))
        {
            return false;
        }
        let permitted = match (self.tool.as_str(), &self.filter) {
            ("reports.read", None) => {
                policy.report_read.unwrap_or(true) && self.relative_path.ends_with(".md")
            }
            ("reports.search", Some(QueryFilter::Reports(f))) => {
                policy.search
                    && policy.report_read.unwrap_or(true)
                    && f.valid()
                    && self.relative_path.is_empty()
            }
            ("files.search", Some(QueryFilter::Files(f))) => {
                policy.file_search
                    && f.valid()
                    && self.relative_path.is_empty()
                    && (!matches!(f.mode, Mode::List | Mode::Stat)
                        || (policy.file_read
                            && self.scope_id.is_some()
                            && self.directory.is_some()))
            }
            ("files.write", None) => {
                policy.file_read && policy.file_search && !self.relative_path.is_empty()
            }
            ("files.read", None) => policy.file_read && !self.relative_path.is_empty(),
            _ => false,
        };
        if !permitted {
            return false;
        }
        let resource = match &self.filter {
            Some(filter) => match serde_json::to_vec(filter) {
                Ok(bytes) => hash(&bytes),
                Err(_) => return false,
            },
            None => {
                if let Some(w) = &self.write {
                    let Ok(data) = serde_json::to_vec(&(
                        &self.relative_path,
                        &w.mode,
                        &w.expected,
                        hash(w.text.as_bytes()),
                    )) else {
                        return false;
                    };
                    hash(&data)
                } else {
                    hash(self.relative_path.as_bytes())
                }
            }
        };
        let resource = match &self.directory {
            Some(dir) => {
                let mut parts = vec![self.root_id.as_str(), dir.identity.as_str()];
                for d in &self.additional {
                    parts.extend([d.root_id.as_str(), d.identity.as_str()]);
                }
                parts.push(&resource);
                hash(parts.join(":").as_bytes())
            }
            None => resource,
        };
        self.kind == if writing { "write" } else { "read" }
            && (!writing
                || policy.grants.iter().any(|g| {
                    g.choice == "once"
                        && g.tool_id == self.tool
                        && g.assistant_id == self.assistant_id
                        && g.call_id == self.call_id
                        && g.task_id == self.task_id
                        && g.path_hash == resource
                }))
            && self.version == "1.0.0"
            && self.revision == policy.revision
            && self.device_id == policy.device_id
            && self.directory_allowed(policy)
            && self.root_id == folder.id
            && matches!(self.assistant_id.as_str(), "main" | "life")
            && valid_id(&self.call_id)
            && valid_id(&self.task_id)
            && (1..=11).contains(&self.attempt)
            && self.expires_at > now()
            && self.expires_at <= now() + 3600000
            && policy.permits(
                &self.tool,
                &self.assistant_id,
                &self.task_id,
                &self.call_id,
                &resource,
            )
    }
    pub fn reference(&self, kind: &str) -> serde_json::Value {
        serde_json::json!({"type":kind,"deviceId":self.device_id,"callId":self.call_id,"attempt":self.attempt,"revision":self.revision})
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn validate_endpoint() {
        for s in [
            "ws://example.com/api/device",
            "wss://name@aria.example/api/device",
            "ws://127.0.0.1/api/device?code=1",
            "file:///tmp/a",
        ] {
            assert!(endpoint(s).is_err())
        }
        for s in [
            "ws://127.0.0.1:3210/api/device",
            "wss://aria.example/api/device",
        ] {
            assert!(endpoint(s).is_ok())
        }
    }
    #[test]
    fn file_capabilities_are_independent_and_filters_are_bound() {
        let temp = tempfile::tempdir().unwrap();
        let folder = Folder::bind(temp.path(), "文件", vec![]).unwrap();
        let mut call:Call=serde_json::from_value(json!({"type":"read","callId":"call","taskId":"task","assistantId":"main","deviceId":"mac","rootId":folder.id,"relativePath":"","tool":"files.search","filter":{"extension":"txt","keyword":"账单","mode":"any"},"version":"1.0.0","attempt":1,"revision":2,"expiresAt":now()+30000})).unwrap();
        let mut p:Policy=serde_json::from_value(json!({"type":"policy","deviceId":"mac","revision":2,"rootId":folder.id,"enabled":false,"search":true,"syncId":"s","grants":[]})).unwrap();
        assert!(!call.allowed(&p, &folder));
        p.file_search = true;
        assert!(call.allowed(&p, &folder));
        p.enabled = true;
        p.grants.push(Grant {
            assistant_id: "main".into(),
            tool_id: "files.search".into(),
            choice: "once".into(),
            task_id: "task".into(),
            call_id: "call".into(),
            path_hash: hash(r#"{"extension":"txt","keyword":"账单","mode":"any"}"#.as_bytes()),
        });
        assert!(call.allowed(&p, &folder));
        call.tool = "reports.search".into();
        assert!(!call.allowed(&p, &folder));
        p.enabled = false;
        call.tool = "files.read".into();
        call.relative_path = "a.txt".into();
        call.filter = None;
        assert!(!call.allowed(&p, &folder));
        p.file_read = true;
        assert!(call.allowed(&p, &folder));
        call.tool = "reports.read".into();
        assert!(!call.allowed(&p, &folder));
    }
    #[test]
    fn metadata_requires_selected_conversation_and_both_capabilities() {
        let temp = tempfile::tempdir().unwrap();
        let folder = Folder::bind(temp.path(), "文件", vec![]).unwrap();
        let mut call:Call=serde_json::from_value(json!({"type":"read","callId":"call","taskId":"task","assistantId":"main","deviceId":"mac","rootId":folder.id,"relativePath":"","tool":"files.search","version":"1.0.0","attempt":1,"revision":2,"expiresAt":now()+30000})).unwrap();
        let mut p:Policy=serde_json::from_value(json!({"type":"policy","deviceId":"mac","revision":2,"rootId":folder.id,"enabled":false,"fileSearch":true,"fileRead":true,"syncId":"s","grants":[]})).unwrap();
        // The two new metadata operations cannot use the global root fallback.
        for mode in ["list", "stat"] {
            call.filter = Some(
                serde_json::from_value(
                    json!({"mode":mode,"extension":"","keyword":"","path":"src"}),
                )
                .unwrap(),
            );
            assert!(!call.allowed(&p, &folder));
            call.directory = Some(Directory {
                path: "".into(),
                identity: "a".repeat(64),
            });
            call.scope_id = Some(hash(b"session"));
            p.selectable_root_ids = Some(vec![folder.id.clone()]);
            p.directory_scopes.insert(call.scope_digest().unwrap());
            assert!(call.allowed(&p, &folder));
            p.file_read = false;
            assert!(!call.allowed(&p, &folder));
            p.file_read = true;
            call.scope_id = None;
            call.directory = None;
            p.selectable_root_ids = None;
        }
    }
    #[test]
    fn conversation_grants_require_the_exact_assistant_directory_and_conversation() {
        let temp = tempfile::tempdir().unwrap();
        let folder = Folder::bind(temp.path(), "资料", vec![]).unwrap();
        let mut p: Policy = serde_json::from_value(json!({"type":"policy","deviceId":"mac","revision":2,"rootId":null,"selectableRootIds":[folder.id],"fileRead":true,"enabled":false,"syncId":"s","grants":[]})).unwrap();
        let mut call: Call = serde_json::from_value(json!({"type":"read","callId":"a","taskId":"b","assistantId":"main","deviceId":"mac","rootId":folder.id,"relativePath":"a.txt","tool":"files.read","version":"1.0.0","attempt":1,"revision":2,"expiresAt":now()+30000})).unwrap();
        assert!(!call.allowed(&p, &folder));
        call.directory = Some(Directory {
            path: "".into(),
            identity: "1".repeat(64),
        });
        call.scope_id = Some(hash(b"first"));
        assert!(!call.allowed(&p, &folder));
        p.directory_scopes.insert(call.scope_digest().unwrap());
        assert!(call.allowed(&p, &folder));
        call.additional.push(AdditionalDirectory {
            root_id: folder.id.clone(),
            path: "extra".into(),
            identity: "9".repeat(64),
        });
        assert!(!call.allowed(&p, &folder));
        p.directory_scopes.extend(call.extra_digests());
        assert!(call.allowed(&p, &folder));
        call.additional[0].identity = "8".repeat(64);
        assert!(!call.allowed(&p, &folder));
        call.additional.clear();
        call.scope_id = Some(hash(b"second"));
        assert!(!call.allowed(&p, &folder));
        call.scope_id = Some(hash(b"first"));
        call.assistant_id = "life".into();
        assert!(!call.allowed(&p, &folder));
        call.assistant_id = "main".into();
        call.directory.as_mut().unwrap().identity = "2".repeat(64);
        assert!(!call.allowed(&p, &folder));
        call.directory = None;
        assert!(!call.allowed(&p, &folder));
    }
    #[test]
    fn requires_current_policy_and_exact_resource() {
        let temp = tempfile::tempdir().unwrap();
        let folder = Folder::bind(temp.path(), "周报", vec![]).unwrap();
        let mut call:Call=serde_json::from_value(json!({"type":"read","callId":"call","taskId":"task","assistantId":"main","deviceId":"mac","rootId":folder.id,"relativePath":"a.md","tool":"reports.read","version":"1.0.0","attempt":1,"revision":2,"expiresAt":now()+30000})).unwrap();
        let mut policy:Policy=serde_json::from_value(json!({"type":"policy","deviceId":"mac","revision":2,"rootId":folder.id,"enabled":true,"syncId":"s","grants":[]})).unwrap();
        assert!(!call.allowed(&policy, &folder));
        policy.grants.push(Grant {
            assistant_id: "main".into(),
            tool_id: "reports.read".into(),
            choice: "once".into(),
            task_id: "task".into(),
            call_id: "call".into(),
            path_hash: hash(b"a.md"),
        });
        assert!(call.allowed(&policy, &folder));
        call.tool = "reports.search".into();
        call.relative_path.clear();
        assert!(!call.allowed(&policy, &folder));
        policy.search = true;
        assert!(!call.allowed(&policy, &folder));
        policy.grants[0].tool_id = "reports.search".into();
        let filter = Filter::default();
        policy.grants[0].path_hash = hash(&serde_json::to_vec(&filter).unwrap());
        call.filter = Some(QueryFilter::Reports(filter));
        assert!(call.allowed(&policy, &folder));
        call.filter = Some(QueryFilter::Reports(Filter {
            keyword: "other".into(),
            ..Default::default()
        }));
        assert!(!call.allowed(&policy, &folder));
        call.filter = Some(QueryFilter::Reports(Filter::default()));
        call.relative_path = "a.md".into();
        assert!(!call.allowed(&policy, &folder));
        call.tool = "reports.read".into();
        call.filter = None;
        assert!(!call.allowed(&policy, &folder));
        policy.grants[0].tool_id = "reports.read".into();
        policy.grants[0].path_hash = hash(b"a.md");
        call.assistant_id = "life".into();
        assert!(!call.allowed(&policy, &folder));
        call.assistant_id = "main".into();
        call.relative_path = "b.md".into();
        assert!(!call.allowed(&policy, &folder));
        policy.enabled = false;
        assert!(call.allowed(&policy, &folder));
        call.revision = 1;
        assert!(!call.allowed(&policy, &folder));
        call.revision = 2;
        call.expires_at = 0;
        assert!(!call.allowed(&policy, &folder));
        call.expires_at = now() + 5000;
        call.tool = "reports.write".into();
        assert!(!call.allowed(&policy, &folder));
    }
}

#[cfg(test)]
mod write_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn write_requires_once_grant_for_the_exact_content_even_when_reads_are_automatic() {
        let temp = tempfile::tempdir().unwrap();
        let folder = Folder::bind(temp.path(), "资料", vec![]).unwrap();
        let scope = hash(b"conversation");
        let identity = hash(b"directory");
        let payload = json!({"type":"write","callId":"call","taskId":"task","assistantId":"main","deviceId":"mac","rootId":folder.id,"relativePath":"a.txt","tool":"files.write","version":"1.0.0","attempt":1,"revision":2,"expiresAt":now()+30000,"directory":{"path":"","identity":identity},"scopeId":scope,"write":{"text":"你好","mode":"create","expected":null}});
        let parsed = serde_json::from_value::<Call>(payload.clone());
        assert!(parsed.is_ok(), "file write frame not recognized");
        let call = parsed.unwrap();
        let mut policy:Policy=serde_json::from_value(json!({"type":"policy","deviceId":"mac","revision":2,"rootId":folder.id,"enabled":false,"fileSearch":true,"fileRead":true,"syncId":"s","grants":[]})).unwrap();
        policy.selectable_root_ids = Some(vec![folder.id.clone()]);
        policy.directory_scopes.insert(call.scope_digest().unwrap());
        assert!(!call.allowed(&policy, &folder));
        let resource = hash(
            json!(["a.txt", "create", null, hash("你好".as_bytes())])
                .to_string()
                .as_bytes(),
        );
        policy.grants.push(Grant {
            assistant_id: "main".into(),
            tool_id: "files.write".into(),
            choice: "once".into(),
            task_id: "task".into(),
            call_id: "call".into(),
            path_hash: hash(format!("{}:{}:{}", folder.id, identity, resource).as_bytes()),
        });
        assert!(call.allowed(&policy, &folder));
        for (field, other) in [
            ("attempt", json!(2)),
            ("type", json!("read")),
            ("relativePath", json!("b.txt")),
            ("taskId", json!("other")),
            ("scopeId", json!(null)),
            (
                "write",
                json!({"mode":"create","expected":null,"text":"改动"}),
            ),
        ] {
            let mut changed = payload.clone();
            changed[field] = other;
            let bad: Call = serde_json::from_value(changed).unwrap();
            assert!(!bad.allowed(&policy, &folder), "{field}");
        }
        policy.grants[0].choice = "always".into();
        assert!(!call.allowed(&policy, &folder));
    }
}
