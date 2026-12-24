import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';

const DB_PATH = process.env.VERCEL
  ? '/tmp/drix_portal.db'
  : path.resolve(process.cwd(), 'drix_portal.db');

const db = new Database(DB_PATH);
if (!process.env.VERCEL) {
  db.pragma('journal_mode = WAL');
}
db.pragma('foreign_keys = ON');

const BCRYPT_ROUNDS = 12;

export function hashPassword(password) {
  return bcrypt.hashSync(String(password), BCRYPT_ROUNDS);
}

export function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false;
  if (!storedHash.startsWith('$2')) return false;
  try {
    return bcrypt.compareSync(String(password), storedHash);
  } catch {
    return false;
  }
}

export function generatePairingCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i++) {
    raw += alphabet[bytes[i] % alphabet.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function getEnvOwnerConfigs() {
  const list = [
    {
      slot: 1,
      email: String(process.env.DRIX_OWNER1_EMAIL || '').trim().toLowerCase(),
      password: String(process.env.DRIX_OWNER1_PASSWORD || '').trim(),
      name: 'Owner Principal 1'
    },
    {
      slot: 2,
      email: String(process.env.DRIX_OWNER2_EMAIL || '').trim().toLowerCase(),
      password: String(process.env.DRIX_OWNER2_PASSWORD || '').trim(),
      name: 'Owner Principal 2'
    }
  ];
  return list.filter((item) => item.email && item.password);
}

function syncEnvOwners() {
  const envOwners = getEnvOwnerConfigs();
  if (envOwners.length === 0) return;

  const findBySlot = db.prepare(`SELECT id FROM drix_users WHERE owner_slot = ?`);
  const findByEmail = db.prepare(`SELECT id FROM drix_users WHERE LOWER(email) = ?`);
  const insertOwner = db.prepare(
    `INSERT INTO drix_users (email, name, password_hash, role, owner_slot, status)
     VALUES (?, ?, ?, 'owner', ?, 'active')`
  );
  const updateOwner = db.prepare(
    `UPDATE drix_users
     SET email = ?, password_hash = ?, role = 'owner', owner_slot = ?, status = 'active'
     WHERE id = ?`
  );
  const clearSlot = db.prepare(
    `UPDATE drix_users SET owner_slot = NULL, role = 'user' WHERE owner_slot = ? AND id != ?`
  );

  for (const cfg of envOwners) {
    const hash = hashPassword(cfg.password);
    const bySlot = findBySlot.get(cfg.slot);
    const byEmail = findByEmail.get(cfg.email);
    const target = bySlot || byEmail;

    if (target) {
      if (bySlot && byEmail && bySlot.id !== byEmail.id) {
        clearSlot.run(cfg.slot, byEmail.id);
        updateOwner.run(cfg.email, hash, cfg.slot, byEmail.id);
      } else {
        updateOwner.run(cfg.email, hash, cfg.slot, target.id);
      }
    } else {
      insertOwner.run(cfg.email, cfg.name, hash, cfg.slot);
    }
  }
}

export function initDrixPortalDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS drix_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'owner')),
      owner_slot INTEGER CHECK (owner_slot IN (1, 2)),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS drix_bots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_user_id INTEGER,
      is_official INTEGER NOT NULL DEFAULT 0 CHECK (is_official IN (0, 1)),
      bot_name TEXT NOT NULL,
      phone_number TEXT NOT NULL DEFAULT '',
      pairing_code TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'restarting', 'offline')),
      avatar_data TEXT NOT NULL DEFAULT '',
      menu_banner_data TEXT NOT NULL DEFAULT '',
      plan_label TEXT NOT NULL DEFAULT 'Mensual',
      paid_until TEXT,
      connected_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_restart_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (owner_user_id) REFERENCES drix_users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS drix_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id INTEGER NOT NULL,
      group_jid TEXT NOT NULL,
      group_name TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (bot_id, group_jid),
      FOREIGN KEY (bot_id) REFERENCES drix_bots(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS drix_group_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_name TEXT NOT NULL,
      member_number TEXT NOT NULL,
      member_role TEXT NOT NULL DEFAULT 'miembro' CHECK (member_role IN ('owner', 'admin', 'miembro')),
      UNIQUE (group_id, member_number),
      FOREIGN KEY (group_id) REFERENCES drix_groups(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS drix_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_by INTEGER,
      FOREIGN KEY (updated_by) REFERENCES drix_users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS drix_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      plan_label TEXT NOT NULL,
      days_added INTEGER NOT NULL,
      amount_usd REAL NOT NULL,
      method TEXT NOT NULL,
      reference TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (bot_id) REFERENCES drix_bots(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES drix_users(id) ON DELETE CASCADE
    );
  `);

  const defaults = {
    prefix: '#',
    anti_spam_enabled: 'true',
    allow_registrations: 'true',
    maintenance_mode: 'false',
    max_subbots_per_user: '3',
    monthly_price_usd: '5',
    welcome_message: 'Bienvenido al grupo. Escribe #menu para ver los comandos de DRIX.',
    official_bio: 'Bot oficial DRIX 🌤 para gestión, utilidades y entretenimiento en grupos de WhatsApp.'
  };

  const insertSetting = db.prepare(
    `INSERT OR IGNORE INTO drix_settings (key, value) VALUES (?, ?)`
  );
  for (const [k, v] of Object.entries(defaults)) {
    insertSetting.run(k, v);
  }

  // Ensure official DRIX bot entry exists once
  const existingOfficial = db.prepare(`SELECT id FROM drix_bots WHERE is_official = 1 LIMIT 1`).get();
  if (!existingOfficial) {
    const info = db
      .prepare(
        `INSERT INTO drix_bots (owner_user_id, is_official, bot_name, phone_number, pairing_code, status, plan_label)
         VALUES (NULL, 1, 'DRIX 🌤', '', '', 'online', 'Oficial')`
      )
      .run();
    const officialBotId = Number(info.lastInsertRowid);

    const g1 = Number(
      db
        .prepare(`INSERT INTO drix_groups (bot_id, group_jid, group_name) VALUES (?, ?, ?)`)
        .run(officialBotId, '120363000000000001@g.us', 'Comunidad DRIX Oficial')
        .lastInsertRowid
    );
    const g2 = Number(
      db
        .prepare(`INSERT INTO drix_groups (bot_id, group_jid, group_name) VALUES (?, ?, ?)`)
        .run(officialBotId, '120363000000000002@g.us', 'Soporte y Utilidades')
        .lastInsertRowid
    );

    const insMember = db.prepare(
      `INSERT OR IGNORE INTO drix_group_members (group_id, member_name, member_number, member_role)
       VALUES (?, ?, ?, ?)`
    );
    insMember.run(g1, 'Owner Principal 1', '1', 'owner');
    insMember.run(g1, 'Owner Principal 2', '2', 'owner');
    insMember.run(g1, 'Moderador Grupo', '5491100000101', 'admin');
    insMember.run(g1, 'Usuario Activo', '5491100000102', 'miembro');

    insMember.run(g2, 'Owner Principal 1', '1', 'owner');
    insMember.run(g2, 'Owner Principal 2', '2', 'owner');
    insMember.run(g2, 'Miembro Soporte', '5491100000103', 'miembro');
  }

  syncEnvOwners();
}

export function getOwnerBootstrapState() {
  const envOwners = getEnvOwnerConfigs();
  if (envOwners.length > 0) {
    return { needsOwnerSetup: false, envConfigured: true };
  }
  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM drix_users WHERE role = 'owner'`)
    .get();
  return {
    needsOwnerSetup: Number(countRow?.cnt || 0) === 0,
    envConfigured: false
  };
}

export function claimInitialOwners({ owner1, owner2 }) {
  const tx = db.transaction(() => {
    const state = getOwnerBootstrapState();
    if (!state.needsOwnerSetup) {
      throw new Error('Los 2 owners principales ya están configurados.');
    }

    const email1 = String(owner1.email || '').trim().toLowerCase();
    const email2 = String(owner2.email || '').trim().toLowerCase();
    if (!email1 || !email2 || email1 === email2) {
      throw new Error('Debes ingresar dos correos diferentes para los 2 owners principales.');
    }

    const ins = db.prepare(
      `INSERT INTO drix_users (email, name, password_hash, role, owner_slot, status, last_login_at)
       VALUES (?, ?, ?, 'owner', ?, 'active', datetime('now'))`
    );
    const info1 = ins.run(email1, String(owner1.name || 'Owner Principal 1').trim().slice(0, 48), hashPassword(owner1.password), 1);
    ins.run(email2, String(owner2.name || 'Owner Principal 2').trim().slice(0, 48), hashPassword(owner2.password), 2);
    return getSafeUserById(Number(info1.lastInsertRowid));
  });
  return tx();
}

export function getSafeUserById(id) {
  return (
    db
      .prepare(
        `SELECT id, email, name, role, status, created_at, last_login_at FROM drix_users WHERE id = ?`
      )
      .get(id) || null
  );
}

export function getAllSettingsMap() {
  const rows = db.prepare(`SELECT key, value FROM drix_settings`).all();
  const out = {};
  for (const row of rows) {
    out[row.key] = row.value;
  }
  return out;
}

export function getOfficialBot() {
  return db.prepare(`SELECT * FROM drix_bots WHERE is_official = 1 LIMIT 1`).get() || null;
}

export function getBotGroupCount(botId) {
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM drix_groups WHERE bot_id = ?`).get(botId);
  return Number(row?.cnt || 0);
}

export function getBotMemberTotal(botId) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM drix_group_members m
       INNER JOIN drix_groups g ON g.id = m.group_id
       WHERE g.bot_id = ?`
    )
    .get(botId);
  return Number(row?.cnt || 0);
}

export { db };
