require('dotenv').config();
const mysql = require('mysql2/promise');

async function migrate() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true,
  });

  console.log('🔄 Running migrations...');

  // Create database
  await connection.query(`CREATE DATABASE IF NOT EXISTS \`${process.env.DB_NAME || 'spark_db'}\`;`);
  await connection.query(`USE \`${process.env.DB_NAME || 'spark_db'}\`;`);

  // Users table
  await connection.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      uuid          VARCHAR(36) NOT NULL UNIQUE,
      name          VARCHAR(100) NOT NULL,
      email         VARCHAR(255) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      avatar_url    VARCHAR(500) DEFAULT NULL,
      gender        ENUM('male','female','other','prefer_not') DEFAULT 'prefer_not',
      is_active     BOOLEAN DEFAULT TRUE,
      is_banned     BOOLEAN DEFAULT FALSE,
      ban_reason    VARCHAR(500) DEFAULT NULL,
      last_seen_at  DATETIME DEFAULT NULL,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_email (email),
      INDEX idx_uuid (uuid),
      INDEX idx_is_active (is_active),
      INDEX idx_is_banned (is_banned)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Refresh tokens table
  await connection.query(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      user_id    BIGINT UNSIGNED NOT NULL,
      token      VARCHAR(500) NOT NULL UNIQUE,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_token (token(255)),
      INDEX idx_user_id (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Sessions table (video chat sessions between two users)
  await connection.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      session_uuid VARCHAR(36) NOT NULL UNIQUE,
      user1_id     BIGINT UNSIGNED NOT NULL,
      user2_id     BIGINT UNSIGNED NOT NULL,
      started_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
      ended_at     DATETIME DEFAULT NULL,
      duration_sec INT UNSIGNED DEFAULT 0,
      ended_by     BIGINT UNSIGNED DEFAULT NULL COMMENT 'Who ended/skipped the session',
      FOREIGN KEY (user1_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (user2_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_session_uuid (session_uuid),
      INDEX idx_user1 (user1_id),
      INDEX idx_user2 (user2_id),
      INDEX idx_started_at (started_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Reports table (user reporting another user)
  await connection.query(`
    CREATE TABLE IF NOT EXISTS reports (
      id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      reporter_id  BIGINT UNSIGNED NOT NULL,
      reported_id  BIGINT UNSIGNED NOT NULL,
      session_id   BIGINT UNSIGNED DEFAULT NULL,
      reason       ENUM('inappropriate','harassment','spam','nudity','underage','other') NOT NULL,
      description  TEXT DEFAULT NULL,
      status       ENUM('pending','reviewed','actioned','dismissed') DEFAULT 'pending',
      created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (reporter_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (reported_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL,
      INDEX idx_reporter (reporter_id),
      INDEX idx_reported (reported_id),
      INDEX idx_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // User stats table (aggregate stats per user)
  await connection.query(`
    CREATE TABLE IF NOT EXISTS user_stats (
      user_id          BIGINT UNSIGNED PRIMARY KEY,
      total_sessions   INT UNSIGNED DEFAULT 0,
      total_time_sec   BIGINT UNSIGNED DEFAULT 0,
      skips_given      INT UNSIGNED DEFAULT 0,
      skips_received   INT UNSIGNED DEFAULT 0,
      reports_made     INT UNSIGNED DEFAULT 0,
      reports_received INT UNSIGNED DEFAULT 0,
      updated_at       DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Blocked users table
  await connection.query(`
    CREATE TABLE IF NOT EXISTS blocked_users (
      id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      blocker_id   BIGINT UNSIGNED NOT NULL,
      blocked_id   BIGINT UNSIGNED NOT NULL,
      created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY unique_block (blocker_id, blocked_id),
      FOREIGN KEY (blocker_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (blocked_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  await connection.end();
  console.log('✅ All tables created successfully!');
  console.log('📦 Database: spark_db is ready.');
}

migrate().catch((err) => {
  console.error('❌ Migration failed:', err.message);
  process.exit(1);
});
