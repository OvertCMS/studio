//! The system keychain (macOS Keychain, Windows Credential Manager, the Secret Service on Linux).
//! Only names on the allow-list can be read or written, so the page cannot use this as a general
//! store; today that is the AI provider keys the person brings.

const SERVICE: &str = "com.overtcms.studio";
const ALLOWED: &[&str] = &["ai-keys", "site-env-key"];

pub fn allowed(name: &str) -> bool {
    ALLOWED.contains(&name)
}

pub fn get(name: &str) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(SERVICE, name).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn set(name: &str, value: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(SERVICE, name).map_err(|e| e.to_string())?;
    entry.set_password(value).map_err(|e| e.to_string())
}

pub fn delete(name: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(SERVICE, name).map_err(|e| e.to_string())?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
