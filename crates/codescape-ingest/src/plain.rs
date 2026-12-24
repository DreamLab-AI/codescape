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

/// Well-known build manifests: listed although their kind is configuration,
/// because the map is about code and these names say nothing. Whole names,
/// compared without regard to case; a variant (`Dockerfile.acme`,
/// `tsconfig.acme.json`) is configuration.
const MANIFESTS: [&str; 26] = [
    "cargo.toml",
    "package.json",
    "pyproject.toml",
    "go.mod",
    "pom.xml",
    "apm.yml",
    "composer.json",
    "deno.json",
    "deno.jsonc",
    "tsconfig.json",
    "tsconfig.app.json",
    "tsconfig.base.json",
    "tsconfig.build.json",
    "tsconfig.node.json",
    "tsconfig.spec.json",
    "tsconfig.test.json",
    "jsconfig.json",
    "project.godot",
    "cmakelists.txt",
    "dockerfile",
    "containerfile",
    "makefile",
    "justfile",
    "gemfile",
    "rakefile",
    "procfile",
];

/// Extensions of configuration files. Their names can say what a machine or a
/// customer is called, so they are listed only on request.
const CONFIG_EXTENSIONS: [&str; 30] = [
    "toml",
    "conf",
    "cfg",
    "cnf",
    "ini",
    "json",
    "jsonc",
    "json5",
    "jsonnet",
    "yaml",
    "yml",
    "xml",
    "plist",
    "properties",
    "env",
    "tf",
    "tfvars",
    "tfstate",
    "hcl",
    "cue",
    "dhall",
    "rego",
    "service",
    "timer",
    "socket",
    "desktop",
    "ovpn",
    "godot",
    "gdextension",
    "dockerfile",
];

/// Endings that say a file is a copy or a template of what comes before them.
const COPY_ENDINGS: [&str; 10] = [
    "bak", "dist", "example", "in", "j2", "jinja", "orig", "sample", "template", "tmpl",
];

/// Whether the file is configuration, to be listed only on request. Build
/// manifests, shaders, stylesheets, Godot scenes and build scripts are not.
pub(crate) fn is_config(rel: &Path) -> bool {
    let Some(name) = rel.file_name().map(|n| n.to_string_lossy().to_lowercase()) else {
        return false;
    };
    if MANIFESTS.contains(&name.as_str()) {
        return false;
    }
    // `dockerfile.acme`, `caddyfile`: what follows the known name is free text.
    let variant = |n: &str| name.strip_prefix(n).is_some_and(|r| r.starts_with('.'));
    if name == "caddyfile" || variant("caddyfile") || NAMES.iter().any(|n| variant(n)) {
        return true;
    }
    let mut rest = name.as_str();
    while let Some((stem, ext)) = rest.rsplit_once('.') {
        if !COPY_ENDINGS.contains(&ext) {
            return CONFIG_EXTENSIONS.contains(&ext);
        }
        rest = stem;
    }
    false
}

/// What the unmapped summary may call a file while configuration is withheld: a
/// well-known extension, else nothing of its name.
pub(crate) fn unmapped_kind(path: &Path) -> String {
    const KINDS: &str = "adb ads asc avsc bat bin blend bz2 capnp class clj cljs cmd cr crt csv d \
        dat db der dll elm erb exe fbs fbx fs fsx glb gltf gleam gpg gz haml hbs hs hx img import \
        iso jar jsonl key lean liquid lock log map mustache ndjson nim npy npz o obj odin onnx otf \
        p12 parquet patch pem pfx pl pm prisma pt ptx pub pug purs pyc raku res rkt safetensors sc \
        scm snap so sqlite spv tar tcl thrift tsv ttf twig uid vhd vhdl wasm woff woff2 xz zip zst";
    let Some(ext) = path.extension() else {
        return "no extension".into();
    };
    let ext = ext.to_string_lossy().to_lowercase();
    if KINDS.split_whitespace().any(|k| k == ext) {
        format!(".{ext}")
    } else {
        "other".into()
    }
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
    fn build_manifests_are_listed_by_their_whole_name_and_configuration_is_not() {
        for listed in [
            "Cargo.toml",
            "a/package.json",
            "pyproject.toml",
            "tsconfig.json",
            "tsconfig.base.json",
            "xr/project.godot",
            "CMakeLists.txt",
            "Dockerfile",
            "go.mod",
            "Makefile",
            "s/glow.gdshader",
            "s/site.scss",
            "s/main.tscn",
            "s/skin.tres",
            "src/user.service.ts",
            "vite.config.ts",
            "flake.nix",
            "a/x.proto",
        ] {
            assert!(!is_config(Path::new(listed)), "{listed}");
        }
        for withheld in [
            "netrc.conf",
            "wg0.conf",
            "env.prod.toml",
            "acme.service",
            "acme.timer",
            "prod.tfvars",
            "main.tf",
            "a/acme.json",
            "values.yaml",
            "tsconfig.acme.json",
            "Dockerfile.acme",
            "acme.dockerfile",
            "Caddyfile",
            "acme.godot",
            "nginx.conf.j2",
            "app.toml.example",
        ] {
            assert!(is_config(Path::new(withheld)), "{withheld}");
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
