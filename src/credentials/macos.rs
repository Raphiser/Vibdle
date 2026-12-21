use super::{Cloud, Native, Vault};
use security_framework::passwords::{
    PasswordOptions, delete_generic_password_options, generic_password,
    set_generic_password_options,
};
use security_framework_sys::base::errSecItemNotFound;

impl Native {
    fn options(&self, provider: Cloud) -> PasswordOptions {
        let mut options = PasswordOptions::new_generic_password(&self.0, provider.name());
        // Restrict every operation to the non-synchronizing keychain.
        options.set_access_synchronized(Some(false));
        options
    }
}

impl Vault for Native {
    fn name(&self) -> &'static str {
        "macOS 키체인"
    }

    fn read(&self, provider: Cloud) -> Result<Option<String>, ()> {
        match generic_password(self.options(provider)) {
            Ok(bytes) => String::from_utf8(bytes).map(Some).map_err(|_| ()),
            Err(e) if e.code() == errSecItemNotFound => Ok(None),
            Err(_) => Err(()),
        }
    }

    fn save(&self, provider: Cloud, key: &str) -> Result<(), ()> {
        set_generic_password_options(key.as_bytes(), self.options(provider)).map_err(|_| ())
    }

    fn delete(&self, provider: Cloud) -> Result<(), ()> {
        match delete_generic_password_options(self.options(provider)) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == errSecItemNotFound => Ok(()),
            Err(_) => Err(()),
        }
    }
}
