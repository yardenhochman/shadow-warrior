use anyhow::{Context, Result};
use sqlx::{sqlite::{SqlitePoolOptions, SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous}, Pool, Sqlite};
use std::str::FromStr;
use std::time::Duration;
use std::sync::Arc;
use tracing::info;
use super::config_store::ConfigStore;
use serde::Serialize;

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct DeviceRecord {
    pub id: i64,
    pub name: String,
    pub device_type: String, // "wled", "tasmota", "punching_bag"
    pub host: String,
    pub port: i32,
    pub metadata: Option<String>,
}

pub struct DatabaseManager {
    pool: Pool<Sqlite>,
    config: Arc<ConfigStore>,
}

/// Database location: `DATABASE_URL`, default `sqlite:shadow_warrior.db` (a bootstrap value, not in the DB).
pub fn database_url() -> String {
    std::env::var("DATABASE_URL").unwrap_or_else(|_| "sqlite:shadow_warrior.db".to_string())
}

impl DatabaseManager {
    pub async fn new(database_url: &str) -> Result<Self> {
        info!("Initializing database: {}", database_url);
        
        let connection_options = SqliteConnectOptions::from_str(database_url)?
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_secs(5))
            .create_if_missing(true);

        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(connection_options)
            .await
            .context("Failed to connect to SQLite")?;

        let config = Arc::new(ConfigStore::new(pool.clone()).await?);
        let manager = Self { pool, config };
        manager.run_migrations().await?;

        Ok(manager)
    }

    /// Runtime configuration (single source of truth, see config_store.rs).
    pub fn config(&self) -> Arc<ConfigStore> {
        self.config.clone()
    }

    async fn run_migrations(&self) -> Result<()> {
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                device_type TEXT NOT NULL,
                host TEXT NOT NULL,
                port INTEGER NOT NULL,
                metadata TEXT,
                UNIQUE(device_type, host, port)
            )"
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )"
        )
        .execute(&self.pool)
        .await?;

        info!("Database migrations completed");
        Ok(())
    }

    pub async fn add_device(&self, name: &str, device_type: &str, host: &str, port: i32, metadata: Option<&str>) -> Result<i64> {
        let _ = sqlx::query(
            "INSERT INTO devices (name, device_type, host, port, metadata) 
             VALUES (?, ?, ?, ?, ?) 
             ON CONFLICT(device_type, host, port) DO UPDATE SET name=excluded.name, metadata=excluded.metadata"
        )
        .bind(name)
        .bind(device_type)
        .bind(host)
        .bind(port)
        .bind(metadata)
        .execute(&self.pool)
        .await?;
        
        Ok(0) // Return 0 as ID since we don't strictly need it for discovery registration
    }

    /// Record a device found by its stable `name` (an mDNS service name) at `host:port`: one row per
    /// name, at its latest address. Rows of the same type left at that address by another device
    /// are dropped (DHCP gave it away).
    pub async fn upsert_device_by_name(&self, name: &str, device_type: &str, host: &str, port: i32) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM devices WHERE device_type = ? AND (name = ? OR (host = ? AND port = ?))")
            .bind(device_type)
            .bind(name)
            .bind(host)
            .bind(port)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO devices (name, device_type, host, port) VALUES (?, ?, ?, ?)")
            .bind(name)
            .bind(device_type)
            .bind(host)
            .bind(port)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Test fixtures only: rows of the legacy `settings` table that the config store migrates.
    #[cfg(test)]
    pub async fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        sqlx::query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .bind(key)
            .bind(value)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn get_devices(&self) -> Result<Vec<DeviceRecord>> {
        let records = sqlx::query_as::<_, DeviceRecord>(
            "SELECT id, name, device_type, host, port, metadata FROM devices"
        )
        .fetch_all(&self.pool)
        .await?;
        
        Ok(records)
    }

    pub async fn delete_device(&self, id: i64) -> Result<()> {
        sqlx::query("DELETE FROM devices WHERE id = ?").bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

pub type SharedDatabaseManager = Arc<DatabaseManager>;

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(d: &[DeviceRecord]) -> Vec<(String, String)> {
        let mut v: Vec<_> = d.iter().map(|r| (r.name.clone(), r.host.clone())).collect();
        v.sort();
        v
    }

    /// A device seen at a new address replaces its old row; an address now held by another
    /// device drops the old holder. Other device types are untouched.
    #[tokio::test]
    async fn a_named_device_keeps_one_row_at_its_latest_address() {
        let db = DatabaseManager::new("sqlite::memory:").await.unwrap();
        db.add_device("a._wled._tcp.local.", "wled", "10.0.0.1", 80, None).await.unwrap();
        db.add_device("b._wled._tcp.local.", "wled", "10.0.0.2", 80, None).await.unwrap();
        db.add_device("plug", "tasmota", "10.0.0.2", 80, None).await.unwrap();
        db.upsert_device_by_name("a._wled._tcp.local.", "wled", "10.0.0.2", 80).await.unwrap();
        let got = rows(&db.get_devices().await.unwrap());
        assert_eq!(got, [("a._wled._tcp.local.".to_string(), "10.0.0.2".to_string()), ("plug".into(), "10.0.0.2".into())]);
        // again: no duplicate
        db.upsert_device_by_name("a._wled._tcp.local.", "wled", "10.0.0.2", 80).await.unwrap();
        assert_eq!(db.get_devices().await.unwrap().len(), 2);
    }
}
