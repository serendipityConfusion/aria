use crate::{
    folder::Folder,
    protocol::{hash, now, Call},
};
use chacha20poly1305::{
    aead::{Aead, Payload},
    ChaCha20Poly1305, KeyInit,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;
pub type Result<T> = std::result::Result<T, &'static str>;
const DB: &str = "本机存储不可用";
#[derive(Default, Serialize, Deserialize, Clone)]
pub struct Config {
    pub url: String,
    pub name: String,
    pub folder: Option<Folder>,
    #[serde(default)]
    pub additional: Vec<Folder>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub model_origins: std::collections::BTreeSet<String>,
    pub calendar: Option<crate::calendar::Selection>,
    pub device: Option<String>,
    pub revision: u32,
}
impl Config {
    pub fn roots(&self) -> impl Iterator<Item = &Folder> {
        self.folder.iter().chain(&self.additional)
    }
    pub fn root(&self, id: &str) -> Result<&Folder> {
        self.roots().find(|f| f.id == id).ok_or("目录不存在")
    }
}
pub struct Store {
    db: Connection,
    cipher: ChaCha20Poly1305,
}
impl Store {
    pub fn open(path: &Path, seed: [u8; 32]) -> Result<Self> {
        let db = Connection::open(path).map_err(|_| DB)?;
        db.execute_batch("PRAGMA secure_delete=ON;PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS config(id INTEGER PRIMARY KEY, data BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS calendar_targets(id TEXT PRIMARY KEY,expires INTEGER NOT NULL,data BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS calendar_calls(id TEXT PRIMARY KEY, binding TEXT NOT NULL, data BLOB NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('received','writing','done')));
  CREATE TABLE IF NOT EXISTS receipts(id TEXT,attempt INTEGER,digest TEXT NOT NULL,revision INTEGER,created INTEGER,body BLOB,finished INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(id,attempt));").map_err(|_|DB)?;
        let key = Sha256::new()
            .chain_update(b"aria.local.v1")
            .chain_update(seed)
            .finalize();
        Ok(Store {
            db,
            cipher: ChaCha20Poly1305::new(&key),
        })
    }
    fn seal(&self, aad: &str, bytes: &[u8]) -> Result<Vec<u8>> {
        let nonce = rand::random::<[u8; 12]>();
        let body = self
            .cipher
            .encrypt(
                (&nonce).into(),
                Payload {
                    aad: aad.as_bytes(),
                    msg: bytes,
                },
            )
            .map_err(|_| DB)?;
        Ok([nonce.as_slice(), &body].concat())
    }
    fn unseal(&self, aad: &str, bytes: &[u8]) -> Result<Vec<u8>> {
        if bytes.len() < 28 {
            return Err(DB);
        }
        self.cipher
            .decrypt(
                bytes[..12].into(),
                Payload {
                    aad: aad.as_bytes(),
                    msg: &bytes[12..],
                },
            )
            .map_err(|_| DB)
    }
    pub fn load(&self) -> Result<Config> {
        let data: Option<Vec<u8>> = self
            .db
            .query_row("SELECT data FROM config WHERE id=1", [], |r| r.get(0))
            .optional()
            .map_err(|_| DB)?;
        match data {
            None => Ok(Config::default()),
            Some(d) => serde_json::from_slice(&self.unseal("config", &d)?).map_err(|_| DB),
        }
    }
    pub fn save(&self, c: &Config) -> Result<()> {
        let data = self.seal("config", &serde_json::to_vec(c).map_err(|_| DB)?)?;
        self.db
            .execute("INSERT OR REPLACE INTO config VALUES(1,?1)", [data])
            .map_err(|_| DB)?;
        Ok(())
    }
    // Pin the exact default calendar and slot between preflight and confirmation.
    // No EventKit ID is included in the reply or exposed to the webview.
    pub fn pin_calendar(&self, id: &str, value: &Value) -> Result<bool> {
        let data = self.seal(
            &format!("target:{id}"),
            &serde_json::to_vec(value).map_err(|_| DB)?,
        )?;
        self.db
            .execute("DELETE FROM calendar_targets WHERE expires<=?1", [now()])
            .map_err(|_| DB)?;
        self.db
            .execute(
                "INSERT OR IGNORE INTO calendar_targets VALUES(?1,?2,?3)",
                params![id, now() + 300000, data],
            )
            .map_err(|_| DB)?;
        Ok(self.calendar_target(id)?.as_ref() == Some(value))
    }
    pub fn calendar_target(&self, id: &str) -> Result<Option<Value>> {
        let data: Option<Vec<u8>> = self
            .db
            .query_row(
                "SELECT data FROM calendar_targets WHERE id=?1 AND expires>?2",
                params![id, now()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| DB)?;
        data.map(|bytes| {
            serde_json::from_slice(&self.unseal(&format!("target:{id}"), &bytes)?).map_err(|_| DB)
        })
        .transpose()
    }
    // 日历写入的幂等记录独立保存，不能随只读缓存清理。
    pub fn calendar_receive(&self, id: &str, binding: &str) -> Result<bool> {
        let encrypted = self.seal(
            &format!("calendar:{id}:{binding}"),
            br#"{"code":"NOT_EXECUTED"}"#,
        )?;
        self.db.execute("INSERT OR IGNORE INTO calendar_calls(id,binding,data,phase) VALUES(?1,?2,?3,'received')",params![id,binding,encrypted]).map(|n|n==1).map_err(|_|DB)
    }
    pub fn calendar_record(&self, id: &str, binding: &str) -> Result<Option<Value>> {
        let row: Option<(String, Vec<u8>, String)> = self
            .db
            .query_row(
                "SELECT binding,data,phase FROM calendar_calls WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|_| DB)?;
        let Some((key, bytes, phase)) = row else {
            return Ok(None);
        };
        if key != binding {
            return Ok(Some(serde_json::json!({"code":"PARAMS_MISMATCH"})));
        }
        let payload = self.unseal(&format!("calendar:{id}:{binding}"), &bytes)?;
        // 仅一个进程能把 received 变为 done 或 writing。并发执行器先行时不得报告未执行。
        if phase=="received" && self.db.execute("UPDATE calendar_calls SET phase='done' WHERE id=?1 AND binding=?2 AND phase='received'",params![id,binding]).map_err(|_|DB)?!=1 {
            return Ok(Some(serde_json::json!({"code":"UNKNOWN"})))
        }
        serde_json::from_slice(&payload).map(Some).map_err(|_| DB)
    }
    pub fn calendar_save(
        &self,
        id: &str,
        binding: &str,
        data: &Value,
        finish: bool,
    ) -> Result<bool> {
        let encrypted = self.seal(
            &format!("calendar:{id}:{binding}"),
            &serde_json::to_vec(data).map_err(|_| DB)?,
        )?;
        let sql = if finish {
            "UPDATE calendar_calls SET data=?3,phase='done' WHERE id=?1 AND binding=?2 AND phase='writing'"
        } else {
            "UPDATE calendar_calls SET data=?3,phase='writing' WHERE id=?1 AND binding=?2 AND phase='received'"
        };
        self.db
            .execute(sql, params![id, binding, encrypted])
            .map(|n| n == 1)
            .map_err(|_| DB)
    }
    pub fn begin(&self, c: &Call) -> Result<bool> {
        let digest = hash(&serde_json::to_vec(c).map_err(|_| DB)?);
        let inserted = self
            .db
            .execute(
                "INSERT OR IGNORE INTO receipts VALUES(?1,?2,?3,?4,?5,NULL,0)",
                params![c.call_id, c.attempt, digest, c.revision, now()],
            )
            .map_err(|_| DB)?;
        if inserted == 0 {
            let same: bool = self
                .db
                .query_row(
                    "SELECT digest=?3 FROM receipts WHERE id=?1 AND attempt=?2",
                    params![c.call_id, c.attempt, digest],
                    |r| r.get(0),
                )
                .map_err(|_| DB)?;
            if !same {
                return Err("调用内容已更改");
            }
        }
        Ok(inserted == 1)
    }
    pub fn complete(&self, c: &Call, v: &Value) -> Result<()> {
        let data = self.seal(
            &format!("{}:{}", c.call_id, c.attempt),
            &serde_json::to_vec(v).map_err(|_| DB)?,
        )?;
        let rows = self
            .db
            .execute(
                "UPDATE receipts SET body=?3,finished=1 WHERE id=?1 AND attempt=?2 AND finished=0",
                params![c.call_id, c.attempt, data],
            )
            .map_err(|_| DB)?;
        if rows != 1 {
            return Err(DB);
        }
        Ok(())
    }
    pub fn receipt(&self, id: &str, attempt: u8) -> Result<Value> {
        let data: Vec<u8> = self
            .db
            .query_row(
                "SELECT body FROM receipts WHERE id=?1 AND attempt=?2",
                params![id, attempt],
                |r| r.get(0),
            )
            .map_err(|_| DB)?;
        serde_json::from_slice(&self.unseal(&format!("{id}:{attempt}"), &data)?).map_err(|_| DB)
    }
    pub fn pending(&self, revision: u32) -> Result<Vec<(String, u8)>> {
        self.db
            .execute(
                "DELETE FROM receipts WHERE created<?1",
                [now().saturating_sub(86400000)],
            )
            .map_err(|_| DB)?;
        self.db.execute("UPDATE receipts SET body=NULL WHERE body IS NOT NULL AND (revision<>?1 OR created<?2)",params![revision,now().saturating_sub(3600000)]).map_err(|_|DB)?;
        let mut stmt = self
            .db
            .prepare("SELECT id,attempt FROM receipts WHERE body IS NOT NULL")
            .map_err(|_| DB)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|_| DB)?;
        rows.collect::<rusqlite::Result<_>>().map_err(|_| DB)
    }
    pub fn ack(&self, id: &str, attempt: u8) -> Result<()> {
        self.db
            .execute(
                "UPDATE receipts SET body=NULL WHERE id=?1 AND attempt=?2",
                params![id, attempt],
            )
            .map_err(|_| DB)?;
        Ok(())
    }
}
#[cfg(test)]
impl Store {
    pub fn acknowledged(&self, expected: usize) -> bool {
        self.db
            .query_row(
                "SELECT COUNT(*) FROM receipts WHERE body IS NULL AND finished=1",
                [],
                |r| r.get::<_, usize>(0),
            )
            .unwrap()
            == expected
            && self
                .db
                .query_row(
                    "SELECT COUNT(*) FROM receipts WHERE body IS NOT NULL",
                    [],
                    |r| r.get::<_, usize>(0),
                )
                .unwrap()
                == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn receipts_survive_restart_and_cannot_be_replaced() {
        let t = tempfile::tempdir().unwrap();
        let path = t.path().join("db");
        let call:Call=serde_json::from_value(serde_json::json!({"type":"read","callId":"call","taskId":"task","assistantId":"main","deviceId":"mac","rootId":"r","relativePath":"a.md","tool":"reports.read","version":"1.0.0","attempt":1,"revision":1,"expiresAt":now()+5000})).unwrap();
        let store = Store::open(&path, [1; 32]).unwrap();
        assert!(store.begin(&call).unwrap());
        assert!(!store.begin(&call).unwrap());
        store
            .complete(&call, &serde_json::json!({"text":"private report"}))
            .unwrap();
        drop(store);
        let store = Store::open(&path, [1; 32]).unwrap();
        assert!(!store.begin(&call).unwrap());
        assert_eq!(store.receipt("call", 1).unwrap()["text"], "private report");
        assert!(!std::fs::read(&path)
            .unwrap()
            .windows(14)
            .any(|s| s == b"private report"));
        store.ack("call", 1).unwrap();
        assert!(store.receipt("call", 1).is_err());
        assert!(store
            .complete(&call, &serde_json::json!({"text":"second"}))
            .is_err());
        assert!(!store.begin(&call).unwrap());
    }
}
