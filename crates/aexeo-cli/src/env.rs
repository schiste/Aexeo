//! Read only the environment required by the selected CLI command.
use aexeo_core::{error::UserContext, user_bail};
use anyhow::Result;
use std::{ffi::OsString, path::PathBuf};

pub(crate) struct ContentChangePaths {
    pub change_path: PathBuf,
    pub verdict_path: PathBuf,
}

impl ContentChangePaths {
    pub fn load() -> Result<Self> {
        Self::read(|key| std::env::var_os(key))
    }

    fn read(get: impl Fn(&str) -> Option<OsString>) -> Result<Self> {
        let required = |key| {
            get(key)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .user_context(format!("{key} is required"))
        };
        Ok(Self {
            change_path: required("CONTENT_GATE_CHANGE_FILE")?,
            verdict_path: required("CONTENT_GATE_VERDICT_FILE")?,
        })
    }
}

// Intentionally no Debug or Serialize. Neither field belongs in diagnostics.
pub(crate) struct AccessCredentials {
    pub id: String,
    pub secret: String,
}

impl AccessCredentials {
    pub fn load(cli_id: Option<String>, cli_secret: Option<String>) -> Result<Option<Self>> {
        Self::resolve(cli_id, cli_secret, |key| std::env::var(key).ok())
    }

    fn resolve(
        cli_id: Option<String>,
        cli_secret: Option<String>,
        get: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<Self>> {
        let id = cli_id.or_else(|| get("CF_ACCESS_CLIENT_ID"));
        let secret = cli_secret.or_else(|| get("CF_ACCESS_CLIENT_SECRET"));
        let (Some(id), Some(secret)) = (id, secret) else {
            // Access is optional. Never inject just one header.
            return Ok(None);
        };
        for value in [&id, &secret] {
            if value.trim().is_empty() || value.chars().any(char::is_control) {
                user_bail!("invalid Cloudflare Access credentials");
            }
        }
        Ok(Some(Self { id, secret }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aexeo_core::error::is_user_error;

    #[test]
    fn content_paths_are_required_and_not_trimmed() {
        let paths = ContentChangePaths::read(|key| Some(format!("{key} ").into())).unwrap();
        assert_eq!(
            paths.change_path,
            PathBuf::from("CONTENT_GATE_CHANGE_FILE ")
        );
        assert_eq!(
            paths.verdict_path,
            PathBuf::from("CONTENT_GATE_VERDICT_FILE ")
        );
        for missing in [None, Some(OsString::new())] {
            let err = ContentChangePaths::read(|key| match key {
                "CONTENT_GATE_CHANGE_FILE" => Some("in".into()),
                _ => missing.clone(),
            })
            .err()
            .unwrap();
            assert!(is_user_error(&err));
            assert_eq!(err.to_string(), "CONTENT_GATE_VERDICT_FILE is required");
        }
    }

    #[test]
    fn access_prefers_each_cli_field_and_requires_a_pair() {
        let access = AccessCredentials::resolve(Some("cli".into()), None, |key| {
            assert_eq!(key, "CF_ACCESS_CLIENT_SECRET");
            Some("env".into())
        })
        .unwrap()
        .unwrap();
        assert_eq!(access.id, "cli");
        assert_eq!(access.secret, "env");
        assert!(
            AccessCredentials::resolve(None, Some("only".into()), |_| None)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn invalid_headers_never_echo_credentials() {
        for invalid in ["", " ", "sensitive\r\nvalue"] {
            let err =
                AccessCredentials::resolve(Some("private".into()), Some(invalid.into()), |_| None)
                    .err()
                    .unwrap();
            assert!(is_user_error(&err));
            assert_eq!(format!("{err:#}"), "invalid Cloudflare Access credentials");
        }
    }
}
