//! Cloud credentials never enter the settings files. Only the OS vault handles
//! persistence. Each provider has its own entry in the current user's vault.
use crate::provider::Cloud;

#[cfg(target_os = "macos")]
#[path = "credentials/macos.rs"]
mod platform;
#[cfg(windows)]
#[path = "credentials/windows.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "credentials/linux.rs"]
mod platform;

pub(crate) trait Vault: Send + Sync {
    fn name(&self) -> &'static str;
    fn read(&self, provider: Cloud) -> Result<Option<String>, ()>;
    fn save(&self, provider: Cloud, key: &str) -> Result<(), ()>;
    fn delete(&self, provider: Cloud) -> Result<(), ()>;
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
struct Native(String);

pub(crate) fn open() -> Option<Box<dyn Vault>> {
    #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
    {
        // Explicitly isolated tests and shared machines can opt out of all
        // credential access, including reads of previously saved entries.
        match crate::app_env::var("KEY_STORAGE").as_deref() {
            Ok("memory") => return None,
            // Tests restart Vibdle with synthetic keys. Only an unoptimized
            // build has this store. A release build stores nothing instead.
            #[cfg(debug_assertions)]
            Ok("test-file") => {
                let root = std::path::PathBuf::from(crate::app_env::var_os("CONFIG_DIR")?);
                return Some(Box::new(TestFile(root.join("test-keys.json"))));
            }
            #[cfg(not(debug_assertions))]
            Ok("test-file") => return None,
            _ => {}
        }
        #[cfg(target_os = "linux")]
        if !std::path::Path::new(platform::TOOL).is_file() {
            return None;
        }
        // Keep the vault identifier stable so stored keys remain accessible after renaming.
        let mut service = "Vibdle Cloud".to_owned();
        if let Some(dir) = crate::app_env::var_os("CONFIG_DIR") {
            let root = std::path::absolute(dir).ok()?;
            service.push_str(" · ");
            service.push_str(root.to_str()?);
        }
        Some(Box::new(Native(service)))
    }
    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    None
}

#[cfg(debug_assertions)]
struct TestFile(std::path::PathBuf);
#[cfg(debug_assertions)]
impl TestFile {
    fn keys(&self) -> Result<std::collections::BTreeMap<String, String>, ()> {
        match std::fs::read(&self.0) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| ()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Default::default()),
            Err(_) => Err(()),
        }
    }
    fn edit(
        &self,
        change: impl FnOnce(&mut std::collections::BTreeMap<String, String>),
    ) -> Result<(), ()> {
        let mut keys = self.keys()?;
        change(&mut keys);
        let bytes = serde_json::to_vec(&keys).map_err(|_| ())?;
        std::fs::write(&self.0, bytes).map_err(|_| ())
    }
}
#[cfg(debug_assertions)]
impl Vault for TestFile {
    fn name(&self) -> &'static str {
        "테스트 저장소"
    }
    fn read(&self, provider: Cloud) -> Result<Option<String>, ()> {
        Ok(self.keys()?.remove(provider.env()))
    }
    fn save(&self, provider: Cloud, key: &str) -> Result<(), ()> {
        self.edit(|keys| {
            keys.insert(provider.env().into(), key.into());
        })
    }
    fn delete(&self, provider: Cloud) -> Result<(), ()> {
        self.edit(|keys| {
            keys.remove(provider.env());
        })
    }
}

pub(crate) fn read(vault: &dyn Vault, provider: Cloud) -> Result<Option<String>, ()> {
    match vault.read(provider)? {
        Some(key) if !Cloud::valid_key(&key) => Err(()),
        other => Ok(other),
    }
}
