//! `shadow-warrior-brain config <cmd>`: inspect and edit the stored configuration offline.
//!
//! Operates directly on the SQLite database (`DATABASE_URL`), so stop the service first
//! (the running brain keeps its loaded copy and would not see the change anyway).

use super::config_store::{parse_value, ConfigStore};
use super::database_manager::DatabaseManager;
use anyhow::{anyhow, bail, Result};
use std::path::Path;

/// Where the installed service keeps its database (it runs with this as working directory).
const SERVICE_DB: &str = "/opt/shadow-brain/shadow_warrior.db";

const USAGE: &str = "usage: shadow-warrior-brain config <command>
  get <key>              value at a dotted key (audio.shout_margin_db); stored, else effective
  set <key> <value>      JSON or YAML scalar (12.5, true, \"x\", [1,2]); validated before writing
  dump                   whole effective config as YAML on stdout
  import <file.yaml>     replace the sections present in the file
  history [N]            last N changes (default 20)
  restore <history-id>   undo that change (key goes back to its previous value)
  reset                  delete all stored sections (history kept; built-in defaults apply)
Options (before the command): --db <file> | --create
Database: --db, else DATABASE_URL, else ./shadow_warrior.db, else /opt/shadow-brain/shadow_warrior.db.
A missing database is an error (never silently created); --create makes a new one. Stop the service first.";

/// The database the CLI works on, and whether it may create it. Pure, so it is testable:
/// `exists` says whether a file is there. The order is `--db`, `DATABASE_URL`, `./shadow_warrior.db`,
/// the service's own database; none of them existing is an error unless `--create` was given.
fn resolve_db(
    explicit: Option<&str>,
    env_url: Option<String>,
    create: bool,
    exists: impl Fn(&Path) -> bool,
) -> Result<String> {
    if let Some(path) = explicit {
        if !create && !exists(Path::new(path)) {
            bail!("database {path} does not exist (--create makes a new one)");
        }
        return Ok(format!("sqlite:{path}"));
    }
    if let Some(url) = env_url {
        let file = url.strip_prefix("sqlite://").or_else(|| url.strip_prefix("sqlite:")).unwrap_or(&url);
        let file = file.split('?').next().unwrap_or(file);
        if !create && !exists(Path::new(file)) {
            bail!("DATABASE_URL points at {file}, which does not exist (--create makes a new one)");
        }
        return Ok(url);
    }
    for candidate in ["shadow_warrior.db", SERVICE_DB] {
        if exists(Path::new(candidate)) {
            return Ok(format!("sqlite:{candidate}"));
        }
    }
    if create {
        return Ok("sqlite:shadow_warrior.db".to_string());
    }
    bail!(
        "no database found (looked for ./shadow_warrior.db and {SERVICE_DB}); pass --db <file> or set DATABASE_URL. \
         --create makes a new empty one in the current directory"
    )
}

/// Split the `--db <file>` / `--create` options off `args`; the rest is returned in order.
pub(crate) fn split_db_args(args: &[String]) -> Result<(Option<String>, bool, Vec<String>)> {
    let (mut explicit, mut create, mut rest) = (None, false, Vec::new());
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--db" => explicit = Some(it.next().ok_or_else(|| anyhow!("--db needs a file\n{USAGE}"))?.clone()),
            "--create" => create = true,
            _ => rest.push(a.clone()),
        }
    }
    Ok((explicit, create, rest))
}

/// Open the database the offline CLIs work on (`--db`, `DATABASE_URL`, `./shadow_warrior.db`, the
/// service's database). A missing database is an error unless `create`.
pub(crate) async fn open_db(who: &str, explicit: Option<&str>, create: bool) -> Result<DatabaseManager> {
    let url = resolve_db(explicit, std::env::var("DATABASE_URL").ok(), create, |p| p.exists())?;
    eprintln!("{who}: using {url}");
    // `create_if_missing` is on inside DatabaseManager; resolve_db has already refused to reach it
    // for a missing file unless --create was given.
    DatabaseManager::new(&url).await
}

pub async fn cli(args: &[String]) -> Result<()> {
    let (explicit, create, rest) = split_db_args(args)?;
    let db = open_db("config", explicit.as_deref(), create).await?;
    run(&db.config(), &rest).await
}

pub async fn run(store: &ConfigStore, args: &[String]) -> Result<()> {
    let arg = |i: usize, what: &str| args.get(i).cloned().ok_or_else(|| anyhow!("missing {what}\n{USAGE}"));
    match args.first().map(String::as_str) {
        Some("get") => {
            let key = arg(1, "<key>")?;
            match store.get_path(&key).await? {
                Some(v) => println!("{}", serde_json::to_string_pretty(&v)?),
                None => bail!("no such key: {key}"),
            }
        }
        Some("set") => {
            let key = arg(1, "<key>")?;
            let value = parse_value(&arg(2, "<value>")?);
            store.set_path(&key, value, "cli").await?;
            println!("ok");
        }
        Some("dump") => print!("{}", store.dump_yaml().await?),
        Some("import") => {
            let file = arg(1, "<file.yaml>")?;
            let names = store.import_yaml_file(Path::new(&file), "cli-import", false).await?;
            println!("imported {} section(s): {}", names.len(), names.join(", "));
        }
        Some("history") => {
            let n = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(20);
            for h in store.history(n).await? {
                println!(
                    "{:>5}  {}  {:<10} [{}]\n       old: {}\n       new: {}",
                    h.id,
                    h.ts,
                    h.key,
                    h.source,
                    h.old_value.as_deref().map_or("(none)".into(), brief),
                    h.new_value.as_deref().map_or("(deleted)".into(), brief),
                );
            }
        }
        Some("restore") => {
            let id: i64 = arg(1, "<history-id>")?.parse().map_err(|_| anyhow!("history id must be a number"))?;
            let key = store.restore(id).await?;
            println!("restored '{key}' to its value before change {id}");
        }
        Some("reset") => {
            store.reset("cli-reset").await?;
            println!("all config sections deleted (history kept)");
        }
        _ => bail!("{USAGE}"),
    }
    Ok(())
}

fn brief(s: &str) -> String {
    if s.chars().count() > 160 {
        format!("{}...", s.chars().take(160).collect::<String>())
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod resolve_tests {
    use super::*;

    #[test]
    fn a_missing_database_is_never_created_silently() {
        let none = |_: &Path| false;
        assert!(resolve_db(None, None, false, none).is_err());
        assert!(resolve_db(Some("/x/a.db"), None, false, none).is_err());
        assert!(resolve_db(None, Some("sqlite:b.db".into()), false, none).is_err());
        assert_eq!(resolve_db(None, None, true, none).unwrap(), "sqlite:shadow_warrior.db");
        assert_eq!(resolve_db(Some("/x/a.db"), None, true, none).unwrap(), "sqlite:/x/a.db");
    }

    #[test]
    fn existing_databases_are_found_in_order() {
        let only_service = |p: &Path| p == Path::new(SERVICE_DB);
        assert_eq!(resolve_db(None, None, false, only_service).unwrap(), format!("sqlite:{SERVICE_DB}"));
        let both = |_: &Path| true;
        assert_eq!(resolve_db(None, None, false, both).unwrap(), "sqlite:shadow_warrior.db");
        assert_eq!(resolve_db(None, Some("sqlite:e.db".into()), false, both).unwrap(), "sqlite:e.db");
        assert_eq!(resolve_db(Some("a.db"), Some("sqlite:e.db".into()), false, both).unwrap(), "sqlite:a.db");
    }
}
