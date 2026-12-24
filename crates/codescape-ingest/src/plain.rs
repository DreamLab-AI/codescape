//! Files graphicle has no extractor for that still belong on the map.
//!
//! graphicle drops what it cannot parse, so a Godot client or a folder of
//! shaders was simply absent. The kinds listed here are shown as files: name,
//! folder and line count. GDScript and Godot's scene files are also read for
//! their symbols and links ([`crate::godot`]). Data, logs, keys, fonts and
//! binaries stay out and are still counted in [`crate::Coverage`]; YAML and HTML are
//! prose to graphicle and come with the documents option.

use std::path::Path;

/// Extensions mapped at file level.
const EXTENSIONS: [&str; 37] = [
    // Godot
    "gd",
    "tscn",
    "tres",
    "gdshader",
    "gdshaderinc",
    "gdextension",
    "godot",
    // Shaders
    "wgsl",
    "glsl",
    "hlsl",
    "vert",
    "frag",
    "comp",
    "geom",
    "metal",
    // Web
    "css",
    "scss",
    "sass",
    "less",
    // Languages with no extractor in this build
    "nix",
    "fish",
    "asm",
    "s",
    "ld",
    "awk",
    "proto",
    "graphql",
    "feature",
    "cmake",
    "mk",
    // Build, service and deployment descriptions
    "toml",
    "conf",
    "service",
    "timer",
    "just",
    "bzl",
    "dockerfile",
];

/// Files known by their whole name.
const NAMES: [&str; 9] = [
    "go.mod",
    "dockerfile",
    "containerfile",
    "makefile",
    "justfile",
    "caddyfile",
    "gemfile",
    "rakefile",
    "procfile",
];

/// Whether a file of this name is mapped at file level when graphicle cannot parse it.
/// The caller applies the ignore rules; names that look like secrets are refused here.
pub(crate) fn is_plain_source(rel: &Path) -> bool {
    let Some(name) = rel.file_name().map(|n| n.to_string_lossy().to_lowercase()) else {
        return false;
    };
    let ext = name.rsplit_once('.').map_or("", |(_, e)| e);
    let known = EXTENSIONS.contains(&ext)
        || NAMES
            .iter()
            .any(|n| name == *n || name.strip_prefix(n).is_some_and(|r| r.starts_with('.')));
    known && !has_private_name(rel)
}

/// Package manifests graphicle can read but never collects.
pub(crate) fn is_manifest_outside_the_walk(path: &Path) -> bool {
    path.file_name().is_some_and(|n| {
        [
            "cargo.toml",
            "pyproject.toml",
            "go.mod",
            "pom.xml",
            "apm.yml",
        ]
        .contains(&&*n.to_string_lossy().to_lowercase())
    })
}

/// Whether any component of `rel` is a [`private_name`].
pub(crate) fn has_private_name(rel: &Path) -> bool {
    rel.components()
        .any(|c| private_name(&c.as_os_str().to_string_lossy()))
}

/// Whether one path component looks like a place for keys. The same rule as the
/// agent hook's (`codescape-hook`, which depends on no other member): what the
/// hook refuses to name, the map does not add.
pub(crate) fn private_name(name: &str) -> bool {
    const KEY_TYPES: [&str; 18] = [
        "pem", "key", "p8", "p12", "pfx", "jks", "keystore", "kdbx", "ppk", "asc", "gpg", "pgp",
        "age", "ovpn", "env", "tfvars", "tfstate", "htpasswd",
    ];
    const DATA_TYPES: [&str; 9] = [
        "", "txt", "json", "yaml", "yml", "toml", "ini", "conf", "cfg",
    ];
    let name = name.to_lowercase();
    if name.starts_with('.') && name != ".github" {
        return true;
    }
    let (stem, kind) = name.rsplit_once('.').unwrap_or((&name, ""));
    let holds_token = DATA_TYPES.contains(&kind)
        && stem.split(|c: char| !c.is_alphanumeric()).any(|w| {
            matches!(
                w,
                "token" | "tokens" | "key" | "keys" | "apikey" | "apikeys"
            )
        });
    ["secret", "credential", "passw"]
        .iter()
        .any(|w| name.contains(w))
        || ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]
            .iter()
            .any(|k| name.starts_with(k))
        || KEY_TYPES.contains(&kind)
        || holds_token
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn common_kinds_are_files_and_data_is_not() {
        for yes in [
            "xr/player.gd",
            "xr/HUD.GD",
            "xr/main.tscn",
            "s/glow.gdshader",
            "a/b.wgsl",
            "Dockerfile",
            "Dockerfile.dev",
            "justfile",
            "crates/x/Cargo.toml",
            "deploy/a.service",
            "flake.nix",
        ] {
            assert!(is_plain_source(Path::new(yes)), "{yes}");
        }
        for no in [
            "a/x.uid",
            "a/log.jsonl",
            "a/run.log",
            "a/font.ttf",
            "a/model.bin",
            "a/icon.import",
            "a/data.csv",
            "CNAME",
            "a/kernel.ptx",
        ] {
            assert!(!is_plain_source(Path::new(no)), "{no}");
        }
    }

    #[test]
    fn secret_looking_names_are_never_added() {
        for no in [
            "prod.env",
            "deploy/tls.key",
            "deploy/secrets.yaml",
            "secrets/app.toml",
            "deploy/api-key.yml",
            "config/db_password.conf",
            "a/credentials.toml",
            ".env.toml",
            ".hidden/a.toml",
            "a/token.yml",
        ] {
            assert!(!is_plain_source(Path::new(no)), "{no}");
        }
    }
}
