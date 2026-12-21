use super::{Cloud, Native, Vault};
use std::{
    io::Write,
    process::{Command, Stdio},
};

pub(super) const TOOL: &str = "/usr/bin/secret-tool";

impl Native {
    fn command(&self, action: &str, provider: Cloud) -> Command {
        let mut command = Command::new(TOOL);
        command.arg(action);
        if action == "store" {
            command.arg(format!("--label=Vibdle API · {}", provider.name()));
        }
        command.args(["application", &self.0, "provider", provider.name()]);
        for service in Cloud::ALL {
            command.env_remove(service.env());
        }
        // Older installations may still export this key to child processes.
        command
            .env_remove("GEMINI_API_KEY")
            .env_remove("VIBDLE_LOCAL_API_KEY")
            .env_remove("RIZZ_LOCAL_API_KEY");
        command
    }
}

impl Vault for Native {
    fn name(&self) -> &'static str {
        "Linux Secret Service"
    }

    fn read(&self, provider: Cloud) -> Result<Option<String>, ()> {
        let out = self.command("lookup", provider).output().map_err(|_| ())?;
        if out.status.success() {
            return String::from_utf8(out.stdout).map(Some).map_err(|_| ());
        }
        if out.status.code() == Some(1) && out.stderr.is_empty() {
            return Ok(None);
        }
        Err(())
    }

    fn save(&self, provider: Cloud, key: &str) -> Result<(), ()> {
        // Secret Service accepts the exact bytes on stdin, never on argv.
        let mut child = self
            .command("store", provider)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| ())?;
        let sent = child
            .stdin
            .take()
            .is_some_and(|mut input| input.write_all(key.as_bytes()).is_ok());
        let status = child.wait().map_err(|_| ())?;
        (sent && status.success()).then_some(()).ok_or(())
    }

    fn delete(&self, provider: Cloud) -> Result<(), ()> {
        let out = self.command("clear", provider).output().map_err(|_| ())?;
        if out.status.success()
            || (out.status.code() == Some(1)
                && out.stderr.is_empty()
                && self.read(provider)?.is_none())
        {
            Ok(())
        } else {
            Err(())
        }
    }
}
