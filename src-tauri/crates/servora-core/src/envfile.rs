//! The one `.env` key Servora may touch: `APP_URL`.
//!
//! A project's `.env` belongs to its owner, so Servora edits it only when the
//! user asks for it while renaming a domain. Everything else in the file —
//! comments, order, quoting, indentation, CRLF line endings and trailing
//! comments — is preserved byte for byte; only the value of that one key can
//! change.
//!
//! The functions here are pure: they take the file contents and return the new
//! contents (or `None` when nothing needs to change), so the caller decides
//! whether to write anything at all.

use std::path::{Path, PathBuf};

/// Environment file name inside a project directory.
pub const ENV_FILE: &str = ".env";

/// The only key Servora rewrites.
pub const APP_URL_KEY: &str = "APP_URL";

/// Path of the `.env` of a project.
pub fn env_path(project: &Path) -> PathBuf {
    project.join(ENV_FILE)
}

/// Current value of `APP_URL`, without surrounding quotes.
pub fn app_url(contents: &str) -> Option<String> {
    contents
        .lines()
        .find_map(|line| assignment(line, APP_URL_KEY).map(|found| found.value))
}

/// Contents with `APP_URL` set to `url`.
///
/// Returns `None` when the key already holds exactly that value, so a rename
/// that does not change the URL never rewrites the file.
pub fn set_app_url(contents: &str, url: &str) -> Option<String> {
    let url = url.trim();
    if url.is_empty() {
        return None;
    }

    let mut segments: Vec<String> = contents.split('\n').map(str::to_string).collect();
    let mut replaced = false;

    for segment in segments.iter_mut() {
        let Some(found) = assignment(segment, APP_URL_KEY) else {
            continue;
        };
        replaced = true;
        if found.value == url {
            return None;
        }
        let mut updated = String::with_capacity(segment.len() + url.len());
        // The offsets sit inside the quotes, so the original quotes stay in the
        // untouched slices around the value.
        updated.push_str(&segment[..found.value_start]);
        updated.push_str(url);
        updated.push_str(&segment[found.value_end..]);
        *segment = updated;
        break;
    }

    if !replaced {
        // The segments are joined with `\n`, so a CRLF file needs the carriage
        // return on the new line too.
        let entry = if contents.contains("\r\n") {
            format!("{APP_URL_KEY}={url}\r")
        } else {
            format!("{APP_URL_KEY}={url}")
        };
        if segments.last().is_some_and(|last| last.is_empty()) {
            // The file ends with a newline: the join leaves an empty last
            // segment, so the new line goes in front of it.
            let index = segments.len() - 1;
            segments.insert(index, entry);
        } else {
            segments.push(entry);
        }
    }

    Some(segments.join("\n"))
}

/// One `KEY=value` line, located inside the original text.
struct Assignment {
    /// Value with quotes removed and trailing comment stripped.
    value: String,
    /// Byte offset of the value, just after the opening quote.
    value_start: usize,
    /// Byte offset just after the value, before the closing quote.
    value_end: usize,
    quote: Option<char>,
}

fn assignment(line: &str, key: &str) -> Option<Assignment> {
    let mut body = line.trim_start();
    if body.starts_with('#') {
        return None;
    }

    let mut cursor = line.len() - body.len();
    if let Some(rest) = body.strip_prefix("export") {
        if rest.starts_with([' ', '\t']) {
            let trimmed = rest.trim_start();
            cursor += "export".len() + (rest.len() - trimmed.len());
            body = trimmed;
        }
    }

    let equals = body.find('=')?;
    if body[..equals].trim_end() != key {
        return None;
    }

    let after_equals = &body[equals + 1..];
    let trimmed_after = after_equals.trim_start_matches([' ', '\t']);
    let value_start = cursor + equals + 1 + (after_equals.len() - trimmed_after.len());
    let rest = trimmed_after;

    let quote = rest
        .chars()
        .next()
        .filter(|character| *character == '"' || *character == '\'');
    if let Some(quote) = quote {
        let inner = &rest[quote.len_utf8()..];
        if let Some(close) = inner.find(quote) {
            return Some(Assignment {
                value: inner[..close].to_string(),
                value_start: value_start + quote.len_utf8(),
                value_end: value_start + quote.len_utf8() + close,
                quote: Some(quote),
            });
        }
    }

    // Unquoted: a `#` that starts the text or follows whitespace begins a
    // comment; everything before it is the value.
    let mut value_length = rest.len();
    for (index, character) in rest.char_indices() {
        if character == '#' && (index == 0 || rest[..index].ends_with([' ', '\t'])) {
            value_length = index;
            break;
        }
    }
    let value = rest[..value_length].trim_end();

    Some(Assignment {
        value: value.to_string(),
        value_start,
        value_end: value_start + value.len(),
        quote: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_value_without_quotes() {
        for (contents, expected) in [
            ("APP_URL=http://shop.test\n", "http://shop.test"),
            ("APP_URL=\"http://shop.test\"\n", "http://shop.test"),
            ("APP_URL='http://shop.test'\n", "http://shop.test"),
            ("export APP_URL=http://shop.test\n", "http://shop.test"),
            ("  APP_URL = http://shop.test  \n", "http://shop.test"),
            ("APP_URL=http://shop.test # local\n", "http://shop.test"),
        ] {
            assert_eq!(app_url(contents).as_deref(), Some(expected), "{contents:?}");
        }
        assert_eq!(app_url("APP_NAME=servora\n"), None);
        assert_eq!(app_url("# APP_URL=http://commented.test\n"), None);
        assert_eq!(app_url("APP_URL_EXTRA=http://other.test\n"), None);
    }

    #[test]
    fn rewrites_only_the_value() {
        let before = "# Servora keeps this\nAPP_NAME=shop\nAPP_URL=http://old.test # stale\nDB_DATABASE=shop\n";
        let after = set_app_url(before, "http://new.test").expect("a change is needed");
        assert_eq!(
            after,
            "# Servora keeps this\nAPP_NAME=shop\nAPP_URL=http://new.test # stale\nDB_DATABASE=shop\n"
        );
        assert_eq!(app_url(&after).as_deref(), Some("http://new.test"));
    }

    #[test]
    fn keeps_quotes_and_export() {
        let after = set_app_url("export APP_URL=\"http://old.test\"\n", "http://new.test").unwrap();
        assert_eq!(after, "export APP_URL=\"http://new.test\"\n");

        let after = set_app_url("APP_URL='http://old.test'\n", "http://new.test").unwrap();
        assert_eq!(after, "APP_URL='http://new.test'\n");
    }

    #[test]
    fn keeps_crlf_line_endings() {
        let before = "APP_NAME=shop\r\nAPP_URL=http://old.test\r\nDB_DATABASE=shop\r\n";
        let after = set_app_url(before, "http://new.test").unwrap();
        assert_eq!(
            after,
            "APP_NAME=shop\r\nAPP_URL=http://new.test\r\nDB_DATABASE=shop\r\n"
        );
        assert!(
            !after.replace("\r\n", "").contains('\n'),
            "CRLF must be preserved: {after:?}"
        );
    }

    #[test]
    fn an_unchanged_value_is_not_rewritten() {
        assert_eq!(
            set_app_url("APP_URL=http://shop.test\n", "http://shop.test"),
            None
        );
        assert_eq!(
            set_app_url("APP_URL=\"http://shop.test\"\n", "http://shop.test"),
            None
        );
    }

    #[test]
    fn appends_the_key_when_it_is_missing() {
        let after = set_app_url("APP_NAME=shop\n", "http://new.test").unwrap();
        assert_eq!(after, "APP_NAME=shop\nAPP_URL=http://new.test\n");

        let after = set_app_url("", "http://new.test").unwrap();
        assert_eq!(after, "APP_URL=http://new.test\n");

        let after = set_app_url("APP_NAME=shop", "http://new.test").unwrap();
        assert_eq!(after, "APP_NAME=shop\nAPP_URL=http://new.test");

        let after = set_app_url("APP_NAME=shop\r\n", "http://new.test").unwrap();
        assert_eq!(after, "APP_NAME=shop\r\nAPP_URL=http://new.test\r\n");
    }

    #[test]
    fn handles_spaces_around_the_equals_sign() {
        let after = set_app_url("APP_URL =http://old.test\n", "http://new.test").unwrap();
        assert_eq!(after, "APP_URL =http://new.test\n");
    }

    #[test]
    fn env_path_is_the_project_dot_env() {
        assert_eq!(
            env_path(Path::new("/home/you/Work/shop")),
            PathBuf::from("/home/you/Work/shop/.env")
        );
    }
}
