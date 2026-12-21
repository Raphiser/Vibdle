use std::{env, ffi::OsString};

// Prefer the new name even when its value is empty. Keep older launch scripts working.
pub fn var_os(suffix: &str) -> Option<OsString> {
    env::var_os(format!("VIBDLE_{suffix}")).or_else(|| env::var_os(format!("RIZZ_{suffix}")))
}

pub fn var(suffix: &str) -> Result<String, env::VarError> {
    var_os(suffix)
        .ok_or(env::VarError::NotPresent)?
        .into_string()
        .map_err(env::VarError::NotUnicode)
}
