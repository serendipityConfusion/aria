use crate::{
    protocol::{hash, now, Policy},
    store::{Result, Store},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub const SYSTEM_CALENDAR: &str = "system-default";

#[derive(Clone, Serialize, Deserialize)]
pub struct Selection {
    pub id: String,
    pub alias: String,
    pub native: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    #[serde(rename = "type")]
    kind: String,
    request_id: String,
    mode: String,
    device_id: String,
    calendar_id: String,
    task_id: String,
    assistant_id: String,
    call_id: String,
    tool: String,
    version: String,
    revision: u32,
    deadline: u64,
    params_hash: String,
    params: Option<Value>,
}

impl Request {
    fn binding(&self) -> String {
        hash(
            &serde_json::to_vec(&json!([
                self.device_id,
                self.calendar_id,
                self.assistant_id,
                self.task_id,
                self.tool,
                self.version,
                self.revision,
                self.deadline,
                self.params_hash
            ]))
            .unwrap(),
        )
    }
}

fn digest(params: &Value) -> String {
    let sorted: BTreeMap<_, _> = params.as_object().into_iter().flatten().collect();
    hash(&serde_json::to_vec(&sorted).unwrap())
}
fn valid(params: &Value, write: bool, probe: bool) -> bool {
    let (Some(start), Some(end), Some(until)) = (
        params["start"].as_u64(),
        params["end"].as_u64(),
        params["until"].as_u64(),
    ) else {
        return false;
    };
    let Some(obj) = params.as_object() else {
        return false;
    };
    start > now()
        && start % 60000 == 0
        && end % 60000 == 0
        && until % 60000 == 0
        && (300000..=28800000).contains(&end.saturating_sub(start))
        && until >= end
        && until - start <= 86400000
        && (probe || until == end)
        && obj.len()
            == if write {
                4 + usize::from(obj.contains_key("reminder"))
            } else {
                3
            }
        && obj.get("reminder").is_none_or(|v| {
            write
                && v.as_u64().is_some_and(|minutes| {
                    matches!(minutes, 0 | 5 | 10 | 15 | 30 | 60) && start > now() + minutes * 60000
                })
        })
        && (!write
            || params["title"].as_str().is_some_and(|t| {
                !t.trim().is_empty() && t.chars().count() <= 80 && !t.chars().any(char::is_control)
            }))
}
pub fn handle(
    db: &Store,
    policy: &Policy,
    selection: Option<&Selection>,
    raw: Value,
    external: impl FnOnce(&Value) -> Value,
) -> Result<Value> {
    let q: Request = serde_json::from_value(raw).map_err(|_| "日历协议校验失败")?;
    let reply = |v: Value| {
        let mut out = json!({"type":"calendarResult","requestId":q.request_id,"deviceId":q.device_id,"callId":q.call_id,"revision":q.revision,"code":v["code"]});
        for key in ["start", "receiptId"] {
            if let Some(value) = v.get(key) {
                out[key] = value.clone()
            }
        }
        out
    };
    let code = |c: &str| Ok(reply(json!({"code":c})));
    let write = q.tool == "calendar.create";
    let probe = q.mode == "probe";
    let lookup = q.mode == "lookup";
    let id = |s: &str| {
        !s.is_empty()
            && s.len() <= 128
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    };
    if q.kind != "calendar"
        || q.version != "1.0.0"
        || q.device_id != policy.device_id
        || !matches!(q.assistant_id.as_str(), "main" | "life")
        || !id(&q.task_id)
        || !id(&q.call_id)
        || (!probe && !lookup && q.mode != "create")
        || (!write && (!probe || q.tool != "calendar.free_busy"))
        || lookup != q.params.is_none()
    {
        return code("PERMISSION_DENIED");
    }
    let key = q.binding();
    let args = q.params.as_ref().unwrap_or(&Value::Null);
    if !lookup && digest(args) != q.params_hash {
        return code("PARAMS_MISMATCH");
    }
    let prior = if probe {
        None
    } else {
        db.calendar_record(&q.call_id, &key)?
    };
    if let Some(record) = &prior {
        if record.get("code").is_some() {
            return Ok(reply(record.clone()));
        }
    } else if lookup {
        return code("MISSING");
    }
    // 只允许从旧绑定读取已有回执。核对外部事件仍要求原日历在当前授权范围内。
    let checking = prior.is_some();
    let denied = if checking {
        "UNKNOWN"
    } else {
        "PERMISSION_DENIED"
    };
    let system = q.calendar_id == SYSTEM_CALENDAR;
    if (!system && selection.map(|s| &s.id) != Some(&q.calendar_id))
        || policy.calendar_id.as_ref() != Some(&q.calendar_id)
        || (!checking && policy.revision != q.revision)
        || !(if write {
            policy.calendar_write
        } else {
            policy.calendar_read
        })
        || !policy.permits(
            &q.tool,
            &q.assistant_id,
            &q.task_id,
            &q.call_id,
            &hash(q.calendar_id.as_bytes()),
        )
    {
        return code(denied);
    }
    let target_key = hash(
        &serde_json::to_vec(&json!([
            q.device_id,
            q.assistant_id,
            q.task_id,
            q.call_id,
            q.revision
        ]))
        .unwrap(),
    );
    let legacy = selection.map(|s| s.native.as_str());
    let command = if let Some(record) = prior {
        let native = if system {
            record["native"].as_str()
        } else {
            legacy
        };
        let Some(native) = native else {
            return code("UNKNOWN");
        };
        json!({"mode":"lookup","callId":q.call_id,"system":system,"native":native,"start":record["start"],"end":record["end"]})
    } else {
        if q.deadline <= now() || q.deadline > now() + 35000 {
            return code("DEADLINE_PASSED");
        }
        if !valid(args, write && !probe, probe) {
            return code("PARAMS_MISMATCH");
        }
        let native = if !system {
            json!(legacy)
        } else if probe {
            Value::Null
        } else {
            let Some(target) = db.calendar_target(&target_key)? else {
                return code("CALENDAR_CHANGED");
            };
            if target["start"] != args["start"]
                || target["end"] != args["end"]
                || !target["native"].is_string()
            {
                return code("CALENDAR_CHANGED");
            }
            target["native"].clone()
        };
        // 先登记接收，核对可原子关闭仍未取得写入资格的调用。
        if !probe && !db.calendar_receive(&q.call_id, &key)? {
            return code("UNKNOWN");
        }
        // 进入 writing 才能调用系统。之后的崩溃只能按原事件标记核对。
        if !probe
            && !db.calendar_save(
                &q.call_id,
                &key,
                &json!({"start":args["start"],"end":args["end"],"native":native}),
                false,
            )?
        {
            return code("UNKNOWN");
        }
        json!({"mode":q.mode,"callId":q.call_id,"system":system,"native":native,"start":args["start"],"end":args["end"],"until":args["until"],"deadline":q.deadline,"reminder":args["reminder"],"title":if probe{Value::Null}else{args["title"].clone()}})
    };
    let raw = external(&command);
    let result = match raw["code"].as_str() {
        Some("ACCESS_PENDING") if probe => {
            return code(if q.deadline <= now() + 1000 {
                "CALENDAR_ACCESS_TIMEOUT"
            } else {
                "ACCESS_PENDING"
            })
        }
        Some("FREE") if probe => {
            if system && write {
                let Some(native) = raw["native"].as_str().filter(|id| !id.is_empty()) else {
                    return code("CALENDAR_UNAVAILABLE");
                };
                let Some(start) = raw["start"].as_u64() else {
                    return code("UNKNOWN");
                };
                let end = start.saturating_add(
                    args["end"].as_u64().unwrap() - args["start"].as_u64().unwrap(),
                );
                if end > args["until"].as_u64().unwrap()
                    || !db.pin_calendar(
                        &target_key,
                        &json!({"start":start,"end":end,"native":native}),
                    )?
                {
                    return code("CALENDAR_CHANGED");
                }
            }
            json!({"code":"FREE","start":raw["start"]})
        }
        Some("OK") if !probe => match raw["id"].as_str().filter(|v| !v.is_empty()) {
            Some(id) => json!({"code":"OK","receiptId":hash(id.as_bytes())}),
            None => return code("UNKNOWN"),
        },
        Some(
            "PRECONDITION_CHANGED"
            | "PERMISSION_DENIED"
            | "DEADLINE_PASSED"
            | "NOT_EXECUTED"
            | "CALENDAR_ACCESS_DENIED"
            | "CALENDAR_ACCESS_TIMEOUT"
            | "CALENDAR_RESTRICTED"
            | "CALENDAR_UNAVAILABLE"
            | "CALENDAR_CHANGED",
        ) if !checking => json!({"code":raw["code"]}),
        _ => return code("UNKNOWN"),
    };
    if !probe && !db.calendar_save(&q.call_id, &key, &result, true)? {
        return code("UNKNOWN");
    }
    Ok(reply(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    fn fixture() -> (Policy, Selection, Value) {
        let selected = Selection {
            id: "a".repeat(32),
            native: "private-id".into(),
            alias: "测试".into(),
        };
        let policy=serde_json::from_value(json!({"type":"policy","deviceId":"mac","revision":3,"enabled":false,"calendarId":selected.id,"calendarRead":true,"calendarWrite":true,"syncId":"x","grants":[]})).unwrap();
        let start = (now() / 60000 + 60) * 60000;
        let params =
            json!({"start":start,"end":start+3600000,"until":start+3600000,"title":"敏感日程"});
        let request = json!({"type":"calendar","mode":"create","requestId":"q","callId":"call-1","deviceId":"mac","revision":3,"calendarId":selected.id,"assistantId":"main","taskId":"task","version":"1.0.0","tool":"calendar.create","deadline":now()+30000,"paramsHash":digest(&params),"params":params});
        (policy, selected, request)
    }
    #[test]
    fn alarm_requires_a_valid_write_and_a_future_time() {
        let (_, _, mut request) = fixture();
        let args = &mut request["params"];
        args["reminder"] = json!(10);
        assert!(valid(args, true, false));
        assert!(!valid(args, false, true));
        args["reminder"] = json!(99);
        assert!(!valid(args, true, false));
        args["reminder"] = json!(60);
        assert!(!valid(args, true, false));
    }
    fn lookup(mut request: Value) -> Value {
        request.as_object_mut().unwrap().remove("params");
        request["mode"] = json!("lookup");
        request
    }
    fn never(_: &Value) -> Value {
        panic!("unexpected external operation")
    }
    fn system_fixture() -> (Policy, Value, Value) {
        let (mut p, _, mut write) = fixture();
        p.calendar_id = Some(SYSTEM_CALENDAR.into());
        write["calendarId"] = json!(SYSTEM_CALENDAR);
        let mut probe = write.clone();
        probe["mode"] = json!("probe");
        probe["params"].as_object_mut().unwrap().remove("title");
        probe["paramsHash"] = json!(digest(&probe["params"]));
        (p, probe, write)
    }

    #[test]
    fn native_bridge_accepts_rust_probe_and_checks_expiry_before_access() {
        let dir = tempdir().unwrap();
        let db = Store::open(&dir.path().join("db"), [2; 32]).unwrap();
        let (policy, probe, _) = system_fixture();
        let result = handle(&db, &policy, None, probe, |cmd| {
            // Simulate expiry between Rust validation and the Swift entry point.
            let mut expired = cmd.clone();
            expired["deadline"] = json!(1);
            invoke_calendar(&expired)
        })
        .unwrap();
        assert_eq!(result["code"], "DEADLINE_PASSED");
    }

    #[test]
    fn system_calendar_requires_an_authorized_probe_and_pins_its_target() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("db");
        let db = Store::open(&path, [2; 32]).unwrap();
        let (mut p, probe, write) = system_fixture();
        assert_eq!(
            handle(&db, &p, None, write.clone(), never).unwrap()["code"],
            "CALENDAR_CHANGED"
        );
        p.enabled = true;
        assert_eq!(
            handle(&db, &p, None, probe.clone(), never).unwrap()["code"],
            "PERMISSION_DENIED"
        );
        p.enabled = false;
        let pending = handle(
            &db,
            &p,
            None,
            probe.clone(),
            |_| json!({"code":"ACCESS_PENDING"}),
        )
        .unwrap();
        assert_eq!(pending["code"], "ACCESS_PENDING");
        p.revision += 1;
        assert_eq!(
            handle(&db, &p, None, probe.clone(), never).unwrap()["code"],
            "PERMISSION_DENIED"
        );
        p.revision -= 1;
        let ready = handle(&db, &p, None, probe.clone(), |cmd| {
            assert!(cmd["native"].is_null());
            json!({"code":"FREE","start":cmd["start"],"native":"private-1"})
        })
        .unwrap();
        assert_eq!(ready["code"], "FREE");
        assert!(!ready.to_string().contains("private-1"));
        let changed = handle(
            &db,
            &p,
            None,
            probe,
            |cmd| json!({"code":"FREE","start":cmd["start"],"native":"private-2"}),
        )
        .unwrap();
        assert_eq!(changed["code"], "CALENDAR_CHANGED");
        drop(db);
        let db = Store::open(&path, [2; 32]).unwrap();
        let result = handle(&db, &p, None, write.clone(), |cmd| {
            assert_eq!(cmd["native"], "private-1");
            assert_eq!(cmd["system"], true);
            json!({"code":"CALENDAR_CHANGED"})
        })
        .unwrap();
        assert_eq!(result["code"], "CALENDAR_CHANGED");
        assert_eq!(handle(&db, &p, None, lookup(write), never).unwrap(), result);
    }

    #[test]
    fn read_only_calendar_probe_does_not_enable_a_write() {
        let db = Store::open(std::path::Path::new(":memory:"), [3; 32]).unwrap();
        let (p, mut probe, write) = system_fixture();
        probe["tool"] = json!("calendar.free_busy");
        for code in [
            "CALENDAR_ACCESS_DENIED",
            "CALENDAR_RESTRICTED",
            "CALENDAR_UNAVAILABLE",
            "FREE",
        ] {
            let out = handle(
                &db,
                &p,
                None,
                probe.clone(),
                |cmd| json!({"code":code,"native":"hidden","start":cmd["start"]}),
            )
            .unwrap();
            assert_eq!(out["code"], code);
            assert!(!out.to_string().contains("hidden"));
        }
        probe["deadline"] = json!(now() + 900);
        let out = handle(&db, &p, None, probe, |_| json!({"code":"ACCESS_PENDING"})).unwrap();
        assert_eq!(out["code"], "CALENDAR_ACCESS_TIMEOUT");
        assert_eq!(
            handle(&db, &p, None, write, never).unwrap()["code"],
            "CALENDAR_CHANGED"
        );
    }
    #[test]
    fn persisted_receipt_and_changed_arguments() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("db");
        let db = Store::open(&path, [1; 32]).unwrap();
        let (p, s, mut r) = fixture();
        let out = handle(&db, &p, Some(&s), r.clone(), |v| {
            assert_eq!(v["mode"], "create");
            json!({"code":"OK","id":"private-event"})
        })
        .unwrap();
        assert_eq!(out["receiptId"], hash(b"private-event"));
        drop(db);
        let db = Store::open(&path, [1; 32]).unwrap();
        assert_eq!(handle(&db, &p, Some(&s), r.clone(), never).unwrap(), out);
        assert_eq!(
            handle(&db, &p, None, lookup(r.clone()), never).unwrap(),
            out
        );
        r["params"]["title"] = json!("替换后的标题");
        r["paramsHash"] = json!(digest(&r["params"]));
        assert_eq!(
            handle(&db, &p, Some(&s), r, never).unwrap()["code"],
            "PARAMS_MISMATCH"
        );
    }
    #[test]
    fn missing_and_late_request_do_not_write() {
        let db = Store::open(std::path::Path::new(":memory:"), [1; 32]).unwrap();
        let (mut p, s, mut r) = fixture();
        assert_eq!(
            handle(&db, &p, Some(&s), lookup(r.clone()), never).unwrap()["code"],
            "MISSING"
        );
        p.enabled = true;
        assert_eq!(
            handle(&db, &p, Some(&s), r.clone(), never).unwrap()["code"],
            "PERMISSION_DENIED"
        );
        p.enabled = false;
        r["deadline"] = json!(now() - 1);
        assert_eq!(
            handle(&db, &p, Some(&s), r, never).unwrap()["code"],
            "DEADLINE_PASSED"
        );
    }
    #[test]
    fn interrupted_before_saving_is_definitive_and_late_delivery_cannot_write() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("db");
        let db = Store::open(&path, [1; 32]).unwrap();
        let (policy, selection, request) = fixture();
        let q: Request = serde_json::from_value(request.clone()).unwrap();
        let binding = q.binding();
        assert!(db.calendar_receive(&q.call_id, &binding).unwrap());
        drop(db);
        let db = Store::open(&path, [1; 32]).unwrap();
        let result = handle(
            &db,
            &policy,
            Some(&selection),
            lookup(request.clone()),
            never,
        )
        .unwrap();
        assert_eq!(result["code"], "NOT_EXECUTED");
        assert_eq!(
            handle(&db, &policy, Some(&selection), request, never).unwrap(),
            result
        );
        assert!(!db
            .calendar_save(&q.call_id, &binding, &json!({}), false)
            .unwrap());
    }
    #[test]
    fn interrupted_write_only_checks_marker_after_restart() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("db");
        let db = Store::open(&path, [1; 32]).unwrap();
        let (p, s, r) = fixture();
        assert!(
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handle(
                &db,
                &p,
                Some(&s),
                r.clone(),
                |_| panic!("interrupted")
            )))
            .is_err()
        );
        drop(db);
        let db = Store::open(&path, [1; 32]).unwrap();
        assert_eq!(
            handle(&db, &p, Some(&s), r.clone(), |v| {
                assert_eq!(v["mode"], "lookup");
                json!({"code":"UNKNOWN"})
            })
            .unwrap()["code"],
            "UNKNOWN"
        );
        assert_eq!(
            handle(&db, &p, Some(&s), lookup(r), |v| {
                assert_eq!(v["mode"], "lookup");
                assert_eq!(v["callId"], "call-1");
                json!({"code":"OK","id":"found"})
            })
            .unwrap()["receiptId"],
            hash(b"found")
        );
    }
    #[test]
    fn rejected_before_save_and_probe_are_distinct() {
        let db = Store::open(std::path::Path::new(":memory:"), [1; 32]).unwrap();
        let (p, s, mut r) = fixture();
        let original = r.clone();
        r["mode"] = json!("probe");
        r["params"].as_object_mut().unwrap().remove("title");
        r["paramsHash"] = json!(digest(&r["params"]));
        assert_eq!(
            handle(
                &db,
                &p,
                Some(&s),
                r.clone(),
                |v| json!({"code":"FREE","start":v["start"]})
            )
            .unwrap()["code"],
            "FREE"
        );
        r = original;
        assert_eq!(
            handle(
                &db,
                &p,
                Some(&s),
                r.clone(),
                |_| json!({"code":"PRECONDITION_CHANGED"})
            )
            .unwrap()["code"],
            "PRECONDITION_CHANGED"
        );
        assert_eq!(
            handle(&db, &p, Some(&s), lookup(r), never).unwrap()["code"],
            "PRECONDITION_CHANGED"
        );
    }
}

#[cfg(not(test))]
pub fn native(command: &Value) -> Value {
    invoke_calendar(command)
}

fn invoke_calendar(command: &Value) -> Value {
    use std::ffi::{c_char, CStr, CString};
    extern "C-unwind" {
        fn aria_calendar(input: *const c_char) -> *mut c_char;
    }
    let input = CString::new(command.to_string()).unwrap();
    // Swift's do/catch cannot handle NSException. Discard any exception reaching
    // the FFI boundary without including native error details in the receipt.
    let ptr = objc2::exception::catch(|| unsafe { aria_calendar(input.as_ptr()) })
        .unwrap_or(std::ptr::null_mut());
    if ptr.is_null() {
        return json!({"code":"UNKNOWN"});
    }
    // Swift decodes synchronously and returns a strdup allocation owned by Rust.
    unsafe {
        let response = serde_json::from_slice(CStr::from_ptr(ptr).to_bytes());
        libc::free(ptr.cast());
        response.unwrap_or_else(|_| json!({"code":"UNKNOWN"}))
    }
}
#[cfg(test)]
pub fn native(command: &Value) -> Value {
    assert_eq!(command["system"], true);
    if command["mode"] == "probe" {
        assert!(command["native"].is_null());
        static PROBES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let attempt = PROBES.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if attempt == 0 {
            return json!({"code":"ACCESS_PENDING"});
        }
        if attempt == 1 && std::env::var("ARIA_TEST_CALENDAR").as_deref() == Ok("denied") {
            return json!({"code":"CALENDAR_ACCESS_DENIED"});
        }
    } else {
        assert_eq!(command["native"], "test-only");
    }
    match command["mode"].as_str() {
        Some("probe") => json!({"code":"FREE","start":command["start"], "native":"test-only"}),
        Some("create") => json!({"code":"OK","id":command["callId"]}),
        _ => json!({"code":"UNKNOWN"}),
    }
}

#[test]
fn native_bridge_rejects_malformed_commands_before_calendar_access() {
    // Never issue a valid probe, create or lookup to the system during a test.
    for command in [
        Value::Null,
        json!({"mode":"unknown","title":"private"}),
        json!({"mode":"create","title":"private","start":1,"end":0}),
        json!({"mode":"lookup","native":"private"}),
    ] {
        assert_eq!(
            invoke_calendar(&command),
            json!({"code":"PERMISSION_DENIED"})
        );
    }
}

#[test]
fn native_busy_intervals_respect_boundaries_and_never_shift_explicit_slots() {
    extern "C" {
        fn aria_next_start(start: i64, duration: i64, busy_start: f64, busy_end: f64) -> i64;
    }
    // Times in milliseconds. No calendar access, only the scheduling arithmetic.
    let next = |start, from, to| unsafe { aria_next_start(start, 600000, from, to) };
    assert_eq!(next(600000, 0., 600000.), 600000);
    assert_eq!(next(600000, 1200000., 1800000.), 600000);
    let candidate = next(600000, 1199999., 1250000.);
    assert_eq!(candidate, 1260000);
    assert!(candidate + 600000 > 1200000);
    assert_eq!(next(candidate, 1200000., 1620000.), 1620000);
}
