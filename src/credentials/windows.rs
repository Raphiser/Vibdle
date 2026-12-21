use super::{Cloud, Native, Vault};
use windows_sys::Win32::{
    Foundation::{ERROR_NOT_FOUND, GetLastError},
    Security::Credentials::{
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree,
        CredReadW, CredWriteW,
    },
};

impl Native {
    fn target(&self, provider: Cloud) -> Vec<u16> {
        format!("{}/{}", self.0, provider.name())
            .encode_utf16()
            .chain([0])
            .collect()
    }
}

impl Vault for Native {
    fn name(&self) -> &'static str {
        "Windows 자격 증명 관리자"
    }

    fn read(&self, provider: Cloud) -> Result<Option<String>, ()> {
        let target = self.target(provider);
        let mut raw = std::ptr::null_mut();
        // SAFETY: target is NUL-terminated. A successful read returns a single
        // owned allocation. Copy its bounded blob before freeing it exactly once.
        unsafe {
            if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut raw) == 0 {
                return if GetLastError() == ERROR_NOT_FOUND {
                    Ok(None)
                } else {
                    Err(())
                };
            }
            let item = &*raw;
            let size = item.CredentialBlobSize as usize;
            let result = if !item.CredentialBlob.is_null() && (1..=1024).contains(&size) {
                let bytes = std::slice::from_raw_parts(item.CredentialBlob, size);
                std::str::from_utf8(bytes)
                    .map(|s| Some(s.to_owned()))
                    .map_err(|_| ())
            } else {
                Err(())
            };
            CredFree(raw.cast());
            result
        }
    }

    fn save(&self, provider: Cloud, key: &str) -> Result<(), ()> {
        let mut target = self.target(provider);
        let mut user: Vec<_> = provider.name().encode_utf16().chain([0]).collect();
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            UserName: user.as_mut_ptr(),
            CredentialBlob: key.as_ptr().cast_mut(),
            CredentialBlobSize: key.len() as u32,
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..Default::default()
        };
        // SAFETY: CredWriteW copies its inputs synchronously, both strings
        // are NUL-terminated, and the key remains valid throughout the call.
        (unsafe { CredWriteW(&credential, 0) } != 0)
            .then_some(())
            .ok_or(())
    }

    fn delete(&self, provider: Cloud) -> Result<(), ()> {
        let target = self.target(provider);
        // SAFETY: target is a live NUL-terminated string.
        unsafe {
            (CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) != 0
                || GetLastError() == ERROR_NOT_FOUND)
                .then_some(())
                .ok_or(())
        }
    }
}
