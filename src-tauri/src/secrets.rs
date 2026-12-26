//! The system keychain (macOS Keychain, Windows Credential Manager, the Secret Service on Linux).
//! Only names on the allow-list can be read or written, so the page cannot use this as a general
//! store; today that is the AI provider keys the person brings.

const SERVICE: &str = "com.overtcms.studio";
const ALLOWED: &[&str] = &["ai-keys", "site-env-key"];
#[cfg(any(target_os = "windows", test))]
const WINDOWS_CREDENTIAL_MAX_UTF16_BYTES: usize = 2560;

pub fn allowed(name: &str) -> bool {
    ALLOWED.contains(&name)
}

#[cfg(any(target_os = "windows", test))]
fn check_windows_credential_size(value: &str) -> Result<(), String> {
    let utf16_bytes = value.encode_utf16().count().saturating_mul(2);
    if utf16_bytes > WINDOWS_CREDENTIAL_MAX_UTF16_BYTES {
        return Err(
            "The saved keys exceed Windows Credential Manager's 2,560-byte limit. Remove unused keys before saving another."
                .into(),
        );
    }
    Ok(())
}

fn map_keyring_error(err: keyring::Error) -> String {
    match err {
        keyring::Error::TooLong(_, limit) => format!(
            "The saved keys exceed your system keychain's {limit}-byte limit. Remove unused keys before saving another."
        ),
        keyring::Error::NoStorageAccess(_) => {
            "Could not access your system keychain. Make sure it is unlocked and try again.".into()
        }
        keyring::Error::PlatformFailure(_) => {
            "Your system keychain could not complete this request. Try again.".into()
        }
        _ => "Could not update your system keychain.".into(),
    }
}

pub fn get(name: &str) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(SERVICE, name).map_err(map_keyring_error)?;
    match entry.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(map_keyring_error(e)),
    }
}

pub fn set(name: &str, value: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    check_windows_credential_size(value)?;
    let entry = keyring::Entry::new(SERVICE, name).map_err(map_keyring_error)?;
    entry.set_password(value).map_err(map_keyring_error)
}

pub fn delete(name: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(SERVICE, name).map_err(map_keyring_error)?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(map_keyring_error(e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_credential_utf16_limit_is_enforced_with_plain_english_error() {
        let ok_ascii = "a".repeat(1280);
        assert!(check_windows_credential_size(&ok_ascii).is_ok());

        let too_long_ascii = "a".repeat(1281);
        let err = check_windows_credential_size(&too_long_ascii).unwrap_err();
        assert!(err.contains("2,560-byte limit"));
        assert!(!err.contains(&too_long_ascii));

        // Surrogate pairs take 4 UTF-16 bytes each (640 * 4 = 2560 OK, 641 * 4 = 2564 rejected).
        let ok_emoji = "\u{1F511}".repeat(640);
        assert!(check_windows_credential_size(&ok_emoji).is_ok());
        let too_long_emoji = "\u{1F511}".repeat(641);
        assert!(check_windows_credential_size(&too_long_emoji).is_err());
    }

    #[test]
    fn keyring_blob_limit_maps_to_plain_english() {
        let msg = map_keyring_error(keyring::Error::TooLong("password encoded as UTF-16".into(), 2560));
        assert!(msg.contains("2560-byte limit"));
        assert!(!msg.contains("password encoded as UTF-16"));
    }
}
