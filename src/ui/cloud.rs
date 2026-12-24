//! Only the active service has a live router. Recreate it on every switch
//! so an old in-flight operation cannot become current again on switching back.
use super::{Error, KEY_CHANGED, Result, decode, upstream_error};
use crate::{
    agents,
    cloud_selection::{History, Model},
    credentials::{self, Vault},
    provider::Cloud,
    routing::Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
};

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Source {
    Saved,
    Environment,
    Session,
}

struct Key {
    value: String,
    source: Source,
}

pub(super) struct Session {
    connection: Option<(Cloud, Arc<Router>)>,
    history: History,
    keys: BTreeMap<Cloud, Key>,
    vault: Option<Arc<dyn Vault>>,
    unreadable: BTreeSet<Cloud>,
    pub(super) revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    #[serde(default)]
    provider: Cloud,
    key_revision: Option<u64>,
    key: Option<String>,
    remember: Option<bool>,
}

impl Session {
    pub fn open(explicit: Option<Cloud>) -> crate::Result<Self> {
        let history = History::open();
        let selected = explicit.or_else(|| history.provider());
        let mut session = Self::load(selected, credentials::open(), Cloud::environment_key)?;
        session.history = history;
        Ok(session)
    }

    fn load(
        selected: Option<Cloud>,
        vault: Option<Box<dyn Vault>>,
        environment: impl Fn(Cloud) -> Option<String>,
    ) -> crate::Result<Self> {
        let mut keys = BTreeMap::new();
        let mut unreadable = BTreeSet::new();
        for service in Cloud::ALL {
            if let Some(store) = vault.as_deref() {
                match credentials::read(store, service) {
                    Ok(Some(value)) => {
                        keys.insert(
                            service,
                            Key {
                                value,
                                source: Source::Saved,
                            },
                        );
                        continue;
                    }
                    Ok(None) => {}
                    Err(()) => {
                        unreadable.insert(service);
                    }
                }
            }
            if let Some(value) = environment(service) {
                keys.insert(
                    service,
                    Key {
                        value,
                        source: Source::Environment,
                    },
                );
            }
        }
        let connection = selected
            .map(|service| {
                let key = keys.get(&service).map(|k| k.value.clone());
                Self::connect(service, key)
            })
            .transpose()?;
        Ok(Self {
            connection,
            history: History::default(),
            keys,
            vault: vault.map(Arc::from),
            unreadable,
            revision: 0,
        })
    }

    fn connect(service: Cloud, key: Option<String>) -> crate::Result<(Cloud, Arc<Router>)> {
        Ok((service, Arc::new(Router::single(service.connect(key)?))))
    }

    fn selected(&self) -> Option<Cloud> {
        self.connection.as_ref().map(|(service, _)| *service)
    }

    pub(super) fn connection(&self) -> Result<(Cloud, Arc<Router>)> {
        self.connection
            .clone()
            .ok_or_else(|| Error::message(409, "API 제공사를 다시 선택하세요."))
    }

    pub fn status(&self) -> Value {
        let selected = self.selected();
        let providers = Cloud::ALL.map(|service| {
            json!({
                "id": service, "name":service.name(), "base":service.base(), "env":service.env(),
                "configured":self.keys.contains_key(&service),
                "source":self.keys.get(&service).map(|k|k.source),
                "readFailed":self.unreadable.contains(&service)
            })
        });
        // Preserve the original storage namespace for existing installs.
        json!({"profile":"openrouter","maxAgents":agents::MAX_RUNNING,
            "provider":selected, "providers":providers,
            "lastModel":selected.and_then(|provider| self.history.model(provider)),
            "keyStore":self.vault.as_ref().map(|store|store.name()),
            "keyConfigured":selected.is_some_and(|provider|self.keys.contains_key(&provider)), "keyRevision":self.revision})
    }

    pub fn check(&self, revision: Option<u64>) -> Result<()> {
        if revision.is_some_and(|v| v != self.revision) {
            return Err(Error::message(409, KEY_CHANGED));
        }
        Ok(())
    }

    pub fn authorized(&self, revision: Option<u64>) -> Result<Arc<Router>> {
        self.check(revision)?;
        let (selected, router) = self.connection()?;
        if !self.keys.contains_key(&selected) {
            return Err(Error(
                403,
                format!("설정에서 {} API 키를 입력하세요.", selected.name()).into(),
            ));
        }
        // Legacy clients without a revision only ever targeted OpenRouter.
        if revision.is_none() && selected != Cloud::OpenRouter {
            return Err(Error::message(409, KEY_CHANGED));
        }
        Ok(router)
    }

    pub fn select_model(&mut self, body: &[u8]) -> Result<Value> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Selection {
            provider: Cloud,
            key_revision: u64,
            model: Model,
        }
        let choice: Selection = decode(body)?;
        self.check(Some(choice.key_revision))?;
        if Some(choice.provider) != self.selected() {
            return Err(Error::message(409, KEY_CHANGED));
        }
        if !choice.model.valid() || self.keys.values().any(|key| key.value == choice.model.id) {
            return Err(Error::message(400, "모델 ID를 확인하세요."));
        }
        self.history
            .remember(choice.provider, Some(choice.model))
            .map_err(|e| Error(500, e.into()))?;
        Ok(json!({"saved": true}))
    }

    fn prepare(&self, body: &[u8]) -> Result<Prepared> {
        let Edit {
            provider,
            key_revision,
            key,
            remember,
        } = decode(body)?;
        self.check(key_revision)?;
        let existing = self.keys.get(&provider);
        let saved = existing.is_some_and(|k| k.source == Source::Saved);
        let change = match key.as_deref().map(str::trim) {
            // Switching providers never writes credentials.
            None if existing.is_none() => {
                return Err(Error::message(400, "먼저 API 키를 등록하세요."));
            }
            None => Change::Switch,
            Some("") => Change::Forget { saved },
            Some(key) if !Cloud::valid_key(key) => {
                return Err(Error::message(400, "API 키 형식을 확인하세요."));
            }
            Some(key) => {
                let remember = remember.unwrap_or(self.vault.is_some());
                if !remember && saved {
                    return Err(Error::message(
                        400,
                        "임시 키를 사용하려면 기존에 저장한 키를 먼저 지워 주세요.",
                    ));
                }
                Change::Set {
                    key: key.to_owned(),
                    remember,
                }
            }
        };
        if self.vault.is_none()
            && matches!(
                change,
                Change::Forget { saved: true } | Change::Set { remember: true, .. }
            )
        {
            return Err(Error::message(
                503,
                "이 기기의 보안 저장소를 사용할 수 없어요.",
            ));
        }
        // Prepare the connection before writing anything. Failed vault operations
        // leave both the previous router and browser revision untouched.
        let selected = if matches!(change, Change::Forget { .. }) {
            self.selected()
        } else {
            Some(provider)
        };
        let connection = selected
            .map(|active| {
                let key = match &change {
                    Change::Set { key, .. } if active == provider => Some(key.clone()),
                    Change::Forget { .. } if active == provider => None,
                    _ => self.keys.get(&active).map(|k| k.value.clone()),
                };
                Self::connect(active, key).map_err(upstream_error)
            })
            .transpose()?;
        Ok(Prepared {
            provider,
            change,
            connection,
            vault: self.vault.clone(),
            revision: self.revision,
        })
    }

    fn commit(&mut self, edit: Prepared) -> Result<Value> {
        self.check(Some(edit.revision))?;
        let provider = edit.provider;
        let forgot = matches!(edit.change, Change::Forget { .. });
        match edit.change {
            Change::Switch => {}
            Change::Forget { .. } => {
                self.keys.remove(&provider);
            }
            Change::Set { key, remember } => {
                let source = if remember {
                    self.unreadable.remove(&provider);
                    Source::Saved
                } else {
                    Source::Session
                };
                self.keys.insert(provider, Key { value: key, source });
            }
        }
        self.connection = edit.connection;
        self.revision += 1;
        let result = (!forgot).then(|| self.history.remember(provider, None));
        let mut status = self.status();
        if let Some(Err(error)) = result {
            status["selectionError"] = json!(error);
        }
        Ok(status)
    }

    #[cfg(test)]
    fn apply(&mut self, body: &[u8]) -> Result<Value> {
        let edit = self.prepare(body)?;
        edit.store()?;
        self.commit(edit)
    }
}

enum Change {
    Switch,
    Forget { saved: bool },
    Set { key: String, remember: bool },
}

struct Prepared {
    provider: Cloud,
    change: Change,
    connection: Option<(Cloud, Arc<Router>)>,
    vault: Option<Arc<dyn Vault>>,
    revision: u64,
}
impl Prepared {
    fn store(&self) -> Result<()> {
        let Some(vault) = self.vault.as_deref() else {
            return Ok(());
        };
        match &self.change {
            Change::Forget { saved: true } => vault.delete(self.provider).map_err(|_| {
                Error::message(
                    503,
                    "저장한 API 키를 지우지 못했어요. 보안 저장소의 잠금과 접근 권한을 확인하세요.",
                )
            }),
            Change::Set {
                key,
                remember: true,
            } => vault.save(self.provider, key).map_err(|_| {
                Error::message(
                    503,
                    "API 키를 저장하지 못했어요. 보안 저장소의 잠금과 접근 권한을 확인하세요.",
                )
            }),
            _ => Ok(()),
        }
    }
}

// The OS may hold a vault call open while it asks the user for permission.
// Other tabs keep answering meanwhile. Key edits themselves run one at a time.
pub fn apply(session: &Mutex<Session>, body: &[u8]) -> Result<Value> {
    static EDITS: Mutex<()> = Mutex::new(());
    let _edit = EDITS.lock().unwrap_or_else(|e| e.into_inner());
    let edit = session.lock().unwrap().prepare(body)?;
    edit.store()?;
    session.lock().unwrap().commit(edit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Default)]
    struct TestVault {
        entries: Arc<Mutex<BTreeMap<Cloud, String>>>,
        locked: bool,
    }

    impl Vault for TestVault {
        fn name(&self) -> &'static str {
            "Test"
        }

        fn read(&self, provider: Cloud) -> std::result::Result<Option<String>, ()> {
            if self.locked {
                return Err(());
            }
            Ok(self.entries.lock().unwrap().get(&provider).cloned())
        }

        fn save(&self, provider: Cloud, key: &str) -> std::result::Result<(), ()> {
            if self.locked {
                return Err(());
            }
            self.entries
                .lock()
                .unwrap()
                .insert(provider, key.to_owned());
            Ok(())
        }

        fn delete(&self, provider: Cloud) -> std::result::Result<(), ()> {
            if self.locked {
                return Err(());
            }
            self.entries.lock().unwrap().remove(&provider);
            Ok(())
        }
    }

    #[test]
    fn persistence_respects_key_sources_and_only_commits_successful_edits() {
        let mut vault = TestVault::default();
        let load = |v: &TestVault| {
            Session::load(Some(Cloud::OpenRouter), Some(Box::new(v.clone())), |p| {
                (p == Cloud::OpenAI).then(|| "dummy-env".into())
            })
            .unwrap()
        };
        let mut session = load(&vault);
        assert_eq!(session.status()["providers"][1]["source"], "environment");
        assert!(session.apply(br#"{"provider":"openai"}"#).is_ok());
        assert!(
            session
                .apply(br#"{"provider":"anthropic","key":"dummy-only","remember":false}"#)
                .is_ok()
        );
        assert!(vault.entries.lock().unwrap().is_empty());
        assert!(
            session
                .apply(br#"{"provider":"openai","key":"dummy-first"}"#)
                .is_ok()
        );
        assert!(
            session
                .apply(br#"{"provider":"openai","key":"dummy-second"}"#)
                .is_ok()
        );
        drop(session);

        let mut next = load(&vault);
        assert_eq!(next.keys[&Cloud::OpenAI].value, "dummy-second");
        assert!(!next.keys.contains_key(&Cloud::Anthropic));
        assert_eq!(next.status()["providers"][1]["source"], "saved");
        assert!(!next.status().to_string().contains("dummy-"));
        vault.locked = true;
        next.vault = Some(Arc::new(vault.clone()));
        let previous = next.connection().ok().unwrap().1;
        for key in ["dummy-replacement", ""] {
            let edit = json!({"provider":"openai","key":key});
            assert!(matches!(
                next.apply(edit.to_string().as_bytes()),
                Err(Error(503, _))
            ));
            assert_eq!(next.keys[&Cloud::OpenAI].value, "dummy-second");
            assert!(Arc::ptr_eq(&previous, &next.connection().ok().unwrap().1));
            assert_eq!(next.revision, 0);
        }
        let denied = load(&vault);
        assert_eq!(denied.status()["providers"][0]["readFailed"], true);
        assert!(!denied.keys.contains_key(&Cloud::OpenRouter));
        vault.locked = false;
        let mut unlocked = load(&vault);
        assert!(unlocked.apply(br#"{"provider":"openai","key":""}"#).is_ok());
        assert!(vault.entries.lock().unwrap().is_empty());
        assert_eq!(load(&vault).keys[&Cloud::OpenAI].value, "dummy-env");
    }

    #[test]
    fn a_waiting_key_store_does_not_block_status() {
        use std::sync::mpsc;
        struct Slow(mpsc::Sender<()>, Mutex<mpsc::Receiver<()>>);
        impl Vault for Slow {
            fn name(&self) -> &'static str {
                "Slow"
            }
            fn read(&self, _: Cloud) -> std::result::Result<Option<String>, ()> {
                Ok(None)
            }
            fn save(&self, _: Cloud, _: &str) -> std::result::Result<(), ()> {
                self.0.send(()).unwrap();
                self.1.lock().unwrap().recv().map_err(|_| ())
            }
            fn delete(&self, _: Cloud) -> std::result::Result<(), ()> {
                Ok(())
            }
        }
        let (entered, waiting) = mpsc::channel();
        let (release, permission) = mpsc::channel();
        let session = Session::load(
            Some(Cloud::OpenRouter),
            Some(Box::new(Slow(entered, Mutex::new(permission)))),
            |_| None,
        );
        let session = Mutex::new(session.unwrap());
        std::thread::scope(|scope| {
            let edit = scope.spawn(|| apply(&session, br#"{"key":"dummy-slow"}"#).is_ok());
            waiting.recv().unwrap();
            assert_eq!(session.try_lock().unwrap().status()["keyConfigured"], false);
            release.send(()).unwrap();
            assert!(edit.join().unwrap());
        });
        assert_eq!(session.lock().unwrap().status()["keyConfigured"], true);
    }

    #[test]
    fn switching_back_restores_only_the_matching_key_and_endpoint() {
        let mut session = Session::load(Some(Cloud::OpenRouter), None, |_| None).unwrap();
        for provider in Cloud::ALL {
            let edit = json!({"provider":provider, "key":format!("test-{}", provider.name())});
            assert!(session.apply(edit.to_string().as_bytes()).is_ok());
        }
        for provider in Cloud::ALL {
            let edit = json!({"provider":provider, "keyRevision":session.revision});
            assert!(session.apply(edit.to_string().as_bytes()).is_ok());
            let router = session.authorized(Some(session.revision)).ok().unwrap();
            let route = router.route("demo", Default::default()).unwrap();
            assert_eq!(route.server(), provider.name());
            assert_eq!(route.provider().endpoint(), provider.base());
            assert_eq!(
                route.provider().session_token(),
                Some(format!("test-{}", provider.name()))
            );
        }
    }

    #[test]
    fn a_request_goes_only_to_the_provider_it_was_prepared_for() {
        let mut session = Session::load(Some(Cloud::OpenRouter), None, |_| None).unwrap();
        let set = |provider: &str| {
            json!({"provider":provider,"key":format!("dummy-{provider}")}).to_string()
        };
        assert!(session.apply(set("openrouter").as_bytes()).is_ok());
        // An older page that sends no revision only ever meant OpenRouter.
        assert!(session.authorized(None).is_ok());
        assert!(session.apply(set("openai").as_bytes()).is_ok());
        assert!(matches!(session.authorized(None), Err(Error(409, _))));
        assert!(session.authorized(Some(session.revision)).is_ok());
        assert!(matches!(session.authorized(Some(1)), Err(Error(409, _))));
        // Two edits prepared from the same page. The later one is refused.
        let first = session.prepare(set("anthropic").as_bytes()).ok().unwrap();
        let second = session.prepare(set("openrouter").as_bytes()).ok().unwrap();
        assert!(session.commit(first).is_ok());
        assert!(matches!(session.commit(second), Err(Error(409, _))));
        assert!(session.selected() == Some(Cloud::Anthropic));
        let stale = json!({"provider":"openai","keyRevision":0}).to_string();
        assert!(matches!(
            session.prepare(stale.as_bytes()),
            Err(Error(409, _))
        ));
    }
}
