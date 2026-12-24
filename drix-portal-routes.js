import crypto from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import {
  db,
  initDrixPortalDb,
  hashPassword,
  verifyPassword,
  generatePairingCode,
  getOwnerBootstrapState,
  claimInitialOwners,
  getSafeUserById,
  getAllSettingsMap,
  getOfficialBot,
  getBotGroupCount,
  getBotMemberTotal
} from './drix-portal-db.js';
import { handleOwnerCommand } from './owner-baileys.js';
import { getBankBalance, formatBigInt } from './addbank-alyabot.js';
import {
  negociosCmd,
  invCmd,
  cobrarCmd,
  mejorarCmd,
  prestigioCmd,
  rolesCmd,
  huchaCmd
} from './negocios-alyabot.js';
import { perfilCmd, setCumpleCmd, setGeneroCmd, setEstadoCmd } from './perfil-alyabot.js';
import afkCmd from './afk-alyabot.js';
import { sugCmd, bugCmd } from './reportes-alyabot.js';
import zeusxpCmd from './zeusxp-alyabot.js';

initDrixPortalDb();

const JWT_SECRET = process.env.DRIX_JWT_SECRET || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL = '8h';

const PLANS = Object.freeze({
  '30d': { label: 'Mensual (30 días)', days: 30, factor: 1 },
  '90d': { label: 'Trimestral (90 días)', days: 90, factor: 2.6 },
  '180d': { label: 'Semestral (180 días)', days: 180, factor: 4.8 }
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_IMAGE_DATA_LEN = 560_000;

function sanitizeText(raw, maxLen = 64) {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizePhone(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 16) return '';
  return digits;
}

function validateImageInput(raw) {
  if (raw === undefined) return { valid: true, skip: true, value: '' };
  const str = String(raw ?? '').trim();
  if (!str) return { valid: true, skip: false, value: '' };

  if (/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(str)) {
    if (str.length > MAX_IMAGE_DATA_LEN) {
      return { valid: false, error: 'La imagen es muy pesada (máximo 400 KB).' };
    }
    return { valid: true, skip: false, value: str };
  }

  try {
    const parsed = new URL(str);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { valid: false, error: 'Solo se permiten imágenes https://, http:// o archivos PNG/JPG/WEBP.' };
    }
    if (str.length > 600) {
      return { valid: false, error: 'La URL de imagen es demasiado larga.' };
    }
    return { valid: true, skip: false, value: parsed.toString() };
  } catch {
    return { valid: false, error: 'URL o formato de imagen inválido.' };
  }
}

function signSession(user) {
  return jwt.sign(
    { sub: user.id, role: user.role },
    JWT_SECRET,
    { expiresIn: TOKEN_TTL }
  );
}

function serializeBot(row, { includePrivate = false } = {}) {
  if (!row) return null;
  const ownerRow = row.owner_user_id
    ? db.prepare(`SELECT name FROM drix_users WHERE id = ?`).get(row.owner_user_id)
    : null;
  const base = {
    id: row.id,
    is_official: Boolean(row.is_official),
    bot_name: row.bot_name,
    status: row.status,
    avatar_data: row.avatar_data || '',
    menu_banner_data: row.menu_banner_data || '',
    plan_label: row.plan_label || 'Mensual',
    paid_until: row.paid_until || null,
    group_count: getBotGroupCount(row.id),
    member_total: getBotMemberTotal(row.id),
    owner_label: row.is_official ? 'Bot Oficial' : (ownerRow?.name || 'Usuario'),
    connected_at: row.connected_at,
    last_restart_at: row.last_restart_at || null
  };
  if (includePrivate) {
    base.phone_number = row.phone_number || '';
    base.pairing_code = row.pairing_code || '';
    base.owner_user_id = row.owner_user_id;
  }
  return base;
}

function requireAuth(req, res, next) {
  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ error: 'Inicia sesión para continuar.' });
    return;
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = getSafeUserById(Number(payload.sub));
    if (!user || user.status !== 'active') {
      res.status(401).json({ error: 'Tu sesión no es válida o la cuenta está suspendida.' });
      return;
    }
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'Sesión expirada. Vuelve a iniciar sesión.' });
  }
}

function requireOwner(req, res, next) {
  if (!req.user || req.user.role !== 'owner') {
    res.status(403).json({ error: 'Acceso exclusivo para los 2 owners principales de DRIX.' });
    return;
  }
  next();
}

function assertBotOwnershipOrOwner(req, res, botId) {
  const bot = db.prepare(`SELECT * FROM drix_bots WHERE id = ?`).get(botId);
  if (!bot) {
    res.status(404).json({ error: 'Bot no encontrado.' });
    return null;
  }
  if (bot.is_official) {
    if (req.user.role !== 'owner') {
      res.status(403).json({ error: 'No tienes permiso para modificar el bot oficial DRIX.' });
      return null;
    }
    return bot;
  }
  if (bot.owner_user_id !== req.user.id && req.user.role !== 'owner') {
    res.status(403).json({ error: 'Solo puedes gestionar tu propio bot.' });
    return null;
  }
  return bot;
}

function addDaysIso(baseIso, days) {
  const now = new Date();
  const current = baseIso ? new Date(baseIso) : now;
  const start = current > now ? current : now;
  start.setDate(start.getDate() + days);
  return start.toISOString();
}

const router = express.Router();
router.use(express.json({ limit: '1mb' }));

// ---------- AUTH ----------
router.get('/auth/status', (_req, res) => {
  const boot = getOwnerBootstrapState();
  const settings = getAllSettingsMap();
  const official = getOfficialBot();
  res.json({
    needsOwnerSetup: boot.needsOwnerSetup,
    envConfigured: boot.envConfigured,
    allowRegistrations: settings.allow_registrations !== 'false',
    maintenanceMode: settings.maintenance_mode === 'true',
    officialBotName: official?.bot_name || 'DRIX 🌤'
  });
});

router.post('/auth/bootstrap', (req, res) => {
  try {
    const boot = getOwnerBootstrapState();
    if (!boot.needsOwnerSetup) {
      res.status(403).json({ error: 'La configuración inicial de los 2 owners ya fue completada.' });
      return;
    }
    const o1 = req.body?.owner1 || {};
    const o2 = req.body?.owner2 || {};
    const email1 = String(o1.email || '').trim().toLowerCase();
    const email2 = String(o2.email || '').trim().toLowerCase();
    const pass1 = String(o1.password || '');
    const pass2 = String(o2.password || '');

    if (!EMAIL_RE.test(email1) || !EMAIL_RE.test(email2)) {
      res.status(400).json({ error: 'Ingresa dos correos válidos para los owners principales.' });
      return;
    }
    if (email1 === email2) {
      res.status(400).json({ error: 'Los 2 owners principales deben tener correos diferentes.' });
      return;
    }
    if (pass1.length < 8 || pass2.length < 8) {
      res.status(400).json({ error: 'Las contraseñas deben tener al menos 8 caracteres.' });
      return;
    }

    const user = claimInitialOwners({
      owner1: { email: email1, password: pass1, name: sanitizeText(o1.name || 'Owner Principal 1', 40) },
      owner2: { email: email2, password: pass2, name: sanitizeText(o2.name || 'Owner Principal 2', 40) }
    });
    const token = signSession(user);
    res.status(201).json({ token, user });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'No se pudo completar la configuración inicial.' });
  }
});

router.post('/auth/register', (req, res) => {
  const settings = getAllSettingsMap();
  if (settings.allow_registrations === 'false') {
    res.status(403).json({ error: 'El registro de nuevos usuarios está pausado por administración.' });
    return;
  }

  const name = sanitizeText(req.body?.name, 48);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (name.length < 2) {
    res.status(400).json({ error: 'Escribe tu nombre (mínimo 2 letras).' });
    return;
  }
  if (!EMAIL_RE.test(email)) {
    res.status(400).json({ error: 'Correo electrónico inválido.' });
    return;
  }
  if (password.length < 6) {
    res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres.' });
    return;
  }

  const exists = db.prepare(`SELECT id FROM drix_users WHERE LOWER(email) = ?`).get(email);
  if (exists) {
    res.status(409).json({ error: 'Ya existe una cuenta con ese correo.' });
    return;
  }

  const passwordHash = hashPassword(password);
  const info = db
    .prepare(
      `INSERT INTO drix_users (email, name, password_hash, role, status, last_login_at)
       VALUES (?, ?, ?, 'user', 'active', datetime('now'))`
    )
    .run(email, name, passwordHash);

  const user = getSafeUserById(Number(info.lastInsertRowid));
  const token = signSession(user);
  res.status(201).json({ token, user });
});

router.post('/auth/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!email || !password) {
    res.status(400).json({ error: 'Ingresa tu correo y contraseña.' });
    return;
  }

  const row = db
    .prepare(`SELECT id, email, name, password_hash, role, status FROM drix_users WHERE LOWER(email) = ?`)
    .get(email);

  if (!row || !verifyPassword(password, row.password_hash)) {
    res.status(401).json({ error: 'Correo o contraseña incorrectos.' });
    return;
  }
  if (row.status !== 'active') {
    res.status(403).json({ error: 'Esta cuenta está suspendida.' });
    return;
  }

  db.prepare(`UPDATE drix_users SET last_login_at = datetime('now') WHERE id = ?`).run(row.id);
  const user = getSafeUserById(row.id);
  const token = signSession(user);
  res.json({ token, user });
});

router.get('/auth/me', requireAuth, (req, res) => {
  const settings = getAllSettingsMap();
  const official = getOfficialBot();
  res.json({
    user: req.user,
    officialBotName: official?.bot_name || 'DRIX 🌤',
    prefix: settings.prefix || '#',
    monthlyPriceUsd: Number(settings.monthly_price_usd || 5),
    maintenanceMode: settings.maintenance_mode === 'true'
  });
});

router.post('/auth/logout', (_req, res) => {
  res.json({ ok: true });
});

// ---------- CONNECTED BOTS DIRECTORY ----------
router.get('/connected', requireAuth, (_req, res) => {
  const rows = db
    .prepare(`SELECT * FROM drix_bots ORDER BY is_official DESC, id DESC`)
    .all();
  res.json({
    bots: rows.map((r) => serializeBot(r, { includePrivate: false })),
    totalConnected: rows.filter((r) => r.status === 'online').length,
    totalBots: rows.length
  });
});

// ---------- RUN DRIX BOT COMMANDS ----------
router.post('/bot/command', requireAuth, async (req, res) => {
  try {
    const rawText = String(req.body?.text || '').trim().slice(0, 300);
    if (!rawText) {
      res.status(400).json({ error: 'Escribe un comando para ejecutar.' });
      return;
    }

    const settings = getAllSettingsMap();
    if (settings.maintenance_mode === 'true' && req.user.role !== 'owner') {
      res.status(503).json({ error: 'DRIX está en mantenimiento temporal para usuarios.' });
      return;
    }

    const official = getOfficialBot();
    const targetBotId = Number(req.body?.botId || 0);
    let activeBot = official;
    if (targetBotId > 0) {
      const candidate = db.prepare(`SELECT * FROM drix_bots WHERE id = ?`).get(targetBotId);
      if (candidate && (candidate.is_official || candidate.owner_user_id === req.user.id || req.user.role === 'owner')) {
        activeBot = candidate;
      }
    }

    const botName = activeBot?.bot_name || 'DRIX 🌤';
    const prefix = settings.prefix || '#';

    const firstToken = rawText.split(/\s+/)[0].replace(/^[#./!]/, '').toLowerCase();
    const adminBlocked = new Set([
      'setowner', 'delowner', 'setadmin', 'deladmin',
      'addbank', 'delbank', 'setbanner', 'setmenubanner',
      'smsgp', 'ban', 'unban'
    ]);
    if (adminBlocked.has(firstToken) && req.user.role !== 'owner') {
      res.json({
        botName,
        allowed: false,
        replies: [
          `❌ El comando *${firstToken}* es exclusivo de los 2 owners principales del bot oficial DRIX.`
        ]
      });
      return;
    }

    const replies = [];
    const senderNum = String(req.user.id).padStart(10, '5');
    const mockSock = {
      sendMessage: async (_jid, payload) => {
        if (payload?.text) replies.push(payload.text);
        return { key: { id: `web-${replies.length}` } };
      },
      groupMetadata: async () => ({ subject: `Panel Web ${botName}`, participants: [] })
    };
    const simMsg = {
      key: { id: `web-in-${Date.now()}`, remoteJid: 'web@g.us', participant: `${senderNum}@s.whatsapp.net` },
      sender: `${senderNum}@s.whatsapp.net`,
      chat: 'web@g.us',
      isGroup: true,
      pushName: req.user.name,
      text: rawText,
      mentionedJid: [],
      quoted: null,
      message: { conversation: rawText },
      reply: async (txt) => {
        replies.push(String(txt));
      }
    };
    const args = rawText.split(/\s+/).slice(1);

    if (/^[#./!]?zeusxp(\s|$)/i.test(rawText)) {
      await zeusxpCmd.run({ sock: mockSock, msg: simMsg });
    } else if (/^[#./!]?owner(\s|$)/i.test(rawText)) {
      await handleOwnerCommand(mockSock, simMsg, botName);
    } else if (/^[#./!]?menu(\s|$)/i.test(rawText)) {
      replies.push(
        `📋 *Menú de ${botName}*\n` +
        `Prefijo activo: *${prefix}*\n\n` +
        `• *${prefix}menu* — Lista de comandos\n` +
        `• *.owner* — Contacto de los owners\n` +
        `• *${prefix}zeusxp* — Info y enlace de Zeus XP\n` +
        `• *${prefix}perfil* — Ver tu perfil\n` +
        `• *${prefix}afk [motivo]* — Activar estado AFK\n` +
        `• *${prefix}bal* — Consultar saldo en banco\n` +
        `• *${prefix}negocios / ${prefix}inv / ${prefix}cobrar / ${prefix}roles / ${prefix}hucha*\n` +
        `• *${prefix}sug <mensaje>* — Enviar sugerencia\n` +
        `• *${prefix}bug <mensaje>* — Reportar un error\n` +
        `• *${prefix}sticker* — Generar sticker`
      );
    } else if (/^[#./!]?(bal|balance)(\s|$)/i.test(rawText)) {
      const bal = getBankBalance(`${senderNum}@s.whatsapp.net`, { chatId: 'web@g.us' });
      replies.push(`🏦 Balance en banco de ${req.user.name}: $${formatBigInt(bal)}`);
    } else if (/^[#./!]?(negocios|negocio|inv|inventario|cobrar|collect|mejorar|upgrade|prestigio|prestige|roles|rol|hucha|alcancia|alcancía)(\s|$)/i.test(rawText)) {
      const rpgMap = {
        negocios: negociosCmd, negocio: negociosCmd,
        inv: invCmd, inventario: invCmd,
        cobrar: cobrarCmd, collect: cobrarCmd,
        mejorar: mejorarCmd, upgrade: mejorarCmd,
        prestigio: prestigioCmd, prestige: prestigioCmd,
        roles: rolesCmd, rol: rolesCmd,
        hucha: huchaCmd, alcancia: huchaCmd, 'alcancía': huchaCmd
      };
      const cmd = rpgMap[firstToken];
      await cmd.run({ sock: mockSock, msg: simMsg, args, text: args.join(' ') });
    } else if (/^[#./!]?(perfil|profile|pf|setcumple|setgenero|setestado)(\s|$)/i.test(rawText)) {
      const pfMap = {
        perfil: perfilCmd, profile: perfilCmd, pf: perfilCmd,
        setcumple: setCumpleCmd, setgenero: setGeneroCmd, setestado: setEstadoCmd
      };
      await pfMap[firstToken].run({ sock: mockSock, msg: simMsg, args, text: args.join(' '), isAdmins: false });
    } else if (/^[#./!]?afk(\s|$)/i.test(rawText)) {
      await afkCmd.run({ sock: mockSock, msg: simMsg, args, text: args.join(' ') });
    } else if (/^[#./!]?sug(\s|$)/i.test(rawText)) {
      await sugCmd.run({ sock: mockSock, msg: simMsg, args, text: args.join(' '), groupMetadata: { subject: `Web ${botName}` } });
    } else if (/^[#./!]?bug(\s|$)/i.test(rawText)) {
      await bugCmd.run({ sock: mockSock, msg: simMsg, args, text: args.join(' '), groupMetadata: { subject: `Web ${botName}` } });
    } else if (/^[#./!]?sticker(\s|$)/i.test(rawText)) {
      replies.push(`🎨 Sticker preparado por ${botName}.`);
    } else {
      replies.push(`⚙️ Comando *${rawText.split(/\s+/)[0]}* ejecutado en ${botName}. Prueba ${prefix}menu para ver los comandos disponibles.`);
    }

    res.json({ botName, allowed: true, replies });
  } catch {
    res.status(500).json({ error: 'No se pudo procesar el comando.' });
  }
});

// ---------- USER'S OWN SUB-BOTS ----------
router.get('/my-bots', requireAuth, (req, res) => {
  const rows = db
    .prepare(`SELECT * FROM drix_bots WHERE owner_user_id = ? AND is_official = 0 ORDER BY id DESC`)
    .all(req.user.id);
  const settings = getAllSettingsMap();
  res.json({
    bots: rows.map((r) => serializeBot(r, { includePrivate: true })),
    maxSubbots: Number(settings.max_subbots_per_user || 3),
    monthlyPriceUsd: Number(settings.monthly_price_usd || 5)
  });
});

router.post('/my-bots/connect', requireAuth, (req, res) => {
  const settings = getAllSettingsMap();
  const maxAllowed = Math.max(1, Number(settings.max_subbots_per_user || 3));
  const currentCount = Number(
    db.prepare(`SELECT COUNT(*) AS cnt FROM drix_bots WHERE owner_user_id = ? AND is_official = 0`).get(req.user.id)?.cnt || 0
  );
  if (currentCount >= maxAllowed && req.user.role !== 'owner') {
    res.status(400).json({ error: `Alcanzaste el límite de ${maxAllowed} bots por cuenta.` });
    return;
  }

  const botName = sanitizeText(req.body?.bot_name, 48);
  const phone = sanitizePhone(req.body?.phone_number);
  if (botName.length < 2) {
    res.status(400).json({ error: 'Pon un nombre para tu bot (mínimo 2 letras).' });
    return;
  }
  if (!phone) {
    res.status(400).json({ error: 'Ingresa un número de WhatsApp válido (7 a 16 dígitos, con código de país).' });
    return;
  }

  const pairingCode = generatePairingCode();
  const paidUntil = addDaysIso(null, 30);
  const info = db
    .prepare(
      `INSERT INTO drix_bots (owner_user_id, is_official, bot_name, phone_number, pairing_code, status, plan_label, paid_until)
       VALUES (?, 0, ?, ?, ?, 'online', 'Prueba 30 días', ?)`
    )
    .run(req.user.id, botName, phone, pairingCode, paidUntil);

  const botId = Number(info.lastInsertRowid);
  const gInfo = db
    .prepare(`INSERT INTO drix_groups (bot_id, group_jid, group_name) VALUES (?, ?, ?)`)
    .run(botId, `120363${String(botId).padStart(12, '0')}@g.us`, `Grupo principal de ${botName}`);
  const gid = Number(gInfo.lastInsertRowid);
  db.prepare(
    `INSERT INTO drix_group_members (group_id, member_name, member_number, member_role)
     VALUES (?, ?, ?, 'owner')`
  ).run(gid, req.user.name, phone);

  const created = db.prepare(`SELECT * FROM drix_bots WHERE id = ?`).get(botId);
  res.status(201).json({ bot: serializeBot(created, { includePrivate: true }) });
});

router.patch('/my-bots/:id', requireAuth, (req, res) => {
  const botId = Number(req.params.id);
  const bot = db.prepare(`SELECT * FROM drix_bots WHERE id = ?`).get(botId);
  if (!bot) {
    res.status(404).json({ error: 'Bot no encontrado.' });
    return;
  }
  if (bot.is_official) {
    res.status(403).json({ error: 'No puedes personalizar el bot oficial desde esta sección. Usa tu propio bot.' });
    return;
  }
  if (bot.owner_user_id !== req.user.id) {
    res.status(403).json({ error: 'Solo puedes editar tu propio bot.' });
    return;
  }

  const nextName = req.body?.bot_name !== undefined ? sanitizeText(req.body.bot_name, 48) : bot.bot_name;
  if (!nextName || nextName.length < 2) {
    res.status(400).json({ error: 'El nombre del bot debe tener al menos 2 caracteres.' });
    return;
  }

  const avatarCheck = validateImageInput(req.body?.avatar_data);
  if (!avatarCheck.valid) {
    res.status(400).json({ error: avatarCheck.error });
    return;
  }
  const bannerCheck = validateImageInput(req.body?.menu_banner_data);
  if (!bannerCheck.valid) {
    res.status(400).json({ error: bannerCheck.error });
    return;
  }

  const nextAvatar = avatarCheck.skip ? bot.avatar_data : avatarCheck.value;
  const nextBanner = bannerCheck.skip ? bot.menu_banner_data : bannerCheck.value;

  db.prepare(
    `UPDATE drix_bots
     SET bot_name = ?, avatar_data = ?, menu_banner_data = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(nextName, nextAvatar, nextBanner, botId);

  const updated = db.prepare(`SELECT * FROM drix_bots WHERE id = ?`).get(botId);
  res.json({ bot: serializeBot(updated, { includePrivate: true }) });
});

router.post('/my-bots/:id/restart', requireAuth, (req, res) => {
  const botId = Number(req.params.id);
  const bot = assertBotOwnershipOrOwner(req, res, botId);
  if (!bot) return;

  db.prepare(
    `UPDATE drix_bots
     SET status = 'online', last_restart_at = datetime('now'), updated_at = datetime('now')
     WHERE id = ?`
  ).run(botId);

  const updated = db.prepare(`SELECT * FROM drix_bots WHERE id = ?`).get(botId);
  res.json({
    ok: true,
    message: `Bot "${updated.bot_name}" reiniciado correctamente.`,
    bot: serializeBot(updated, { includePrivate: true })
  });
});

router.post('/my-bots/:id/pay', requireAuth, (req, res) => {
  const botId = Number(req.params.id);
  const bot = db.prepare(`SELECT * FROM drix_bots WHERE id = ?`).get(botId);
  if (!bot || bot.is_official || bot.owner_user_id !== req.user.id) {
    res.status(403).json({ error: 'Solo puedes pagar y renovar tu propio bot.' });
    return;
  }

  const planKey = String(req.body?.plan || '30d');
  const plan = PLANS[planKey];
  if (!plan) {
    res.status(400).json({ error: 'Plan inválido.' });
    return;
  }

  const settings = getAllSettingsMap();
  const basePrice = Math.max(1, Number(settings.monthly_price_usd || 5));
  const amount = Math.round(basePrice * plan.factor * 100) / 100;
  const method = sanitizeText(req.body?.method || 'Transferencia', 32);
  const reference = sanitizeText(req.body?.reference || '', 64);

  const nextPaidUntil = addDaysIso(bot.paid_until, plan.days);

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO drix_payments (bot_id, user_id, plan_label, days_added, amount_usd, method, reference)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(botId, req.user.id, plan.label, plan.days, amount, method, reference);

    db.prepare(
      `UPDATE drix_bots
       SET plan_label = ?, paid_until = ?, status = 'online', updated_at = datetime('now')
       WHERE id = ?`
    ).run(plan.label, nextPaidUntil, botId);
  });
  tx();

  const updated = db.prepare(`SELECT * FROM drix_bots WHERE id = ?`).get(botId);
  res.json({
    ok: true,
    message: `Pago registrado (${plan.label} · $${amount}). Vigente hasta ${new Date(nextPaidUntil).toLocaleDateString('es-ES')}.`,
    bot: serializeBot(updated, { includePrivate: true })
  });
});

router.delete('/my-bots/:id', requireAuth, (req, res) => {
  const botId = Number(req.params.id);
  const bot = db.prepare(`SELECT * FROM drix_bots WHERE id = ?`).get(botId);
  if (!bot) {
    res.status(404).json({ error: 'Bot no encontrado.' });
    return;
  }
  if (bot.is_official) {
    res.status(403).json({ error: 'El bot oficial DRIX no se puede eliminar.' });
    return;
  }
  if (bot.owner_user_id !== req.user.id && req.user.role !== 'owner') {
    res.status(403).json({ error: 'No tienes permiso para desconectar este bot.' });
    return;
  }

  db.prepare(`DELETE FROM drix_bots WHERE id = ?`).run(botId);
  res.json({ ok: true });
});

// ---------- GROUPS & MEMBERS PER BOT ----------
router.get('/my-bots/:id/groups', requireAuth, (req, res) => {
  const botId = Number(req.params.id);
  const bot = assertBotOwnershipOrOwner(req, res, botId);
  if (!bot) return;

  const groups = db
    .prepare(`SELECT * FROM drix_groups WHERE bot_id = ? ORDER BY id DESC`)
    .all(botId);

  const getMembers = db.prepare(
    `SELECT id, member_name, member_number, member_role FROM drix_group_members WHERE group_id = ? ORDER BY
      CASE member_role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, member_name ASC`
  );

  const enriched = groups.map((g) => {
    const members = getMembers.all(g.id);
    return {
      id: g.id,
      group_jid: g.group_jid,
      group_name: g.group_name,
      member_count: members.length,
      members
    };
  });

  res.json({
    bot: serializeBot(bot, { includePrivate: true }),
    group_count: enriched.length,
    groups: enriched
  });
});

router.post('/my-bots/:id/groups', requireAuth, (req, res) => {
  const botId = Number(req.params.id);
  const bot = assertBotOwnershipOrOwner(req, res, botId);
  if (!bot) return;

  const groupName = sanitizeText(req.body?.group_name, 64);
  if (groupName.length < 2) {
    res.status(400).json({ error: 'Escribe el nombre del grupo.' });
    return;
  }
  const jid = sanitizeText(req.body?.group_jid, 64) || `120363${Date.now()}@g.us`;
  const info = db
    .prepare(`INSERT OR REPLACE INTO drix_groups (bot_id, group_jid, group_name, updated_at) VALUES (?, ?, ?, datetime('now'))`)
    .run(botId, jid, groupName);

  const groupId = Number(info.lastInsertRowid);
  const rawMembers = Array.isArray(req.body?.members) ? req.body.members.slice(0, 100) : [];
  const insMem = db.prepare(
    `INSERT OR IGNORE INTO drix_group_members (group_id, member_name, member_number, member_role)
     VALUES (?, ?, ?, ?)`
  );
  for (const m of rawMembers) {
    const num = sanitizePhone(m?.number || m?.member_number);
    const name = sanitizeText(m?.name || m?.member_name || num, 40);
    const role = ['owner', 'admin', 'miembro'].includes(m?.role) ? m.role : 'miembro';
    if (num) insMem.run(groupId, name, num, role);
  }

  res.status(201).json({ ok: true, group_id: groupId });
});

router.post('/my-bots/:id/groups/:groupId/members', requireAuth, (req, res) => {
  const botId = Number(req.params.id);
  const groupId = Number(req.params.groupId);
  const bot = assertBotOwnershipOrOwner(req, res, botId);
  if (!bot) return;

  const group = db.prepare(`SELECT id FROM drix_groups WHERE id = ? AND bot_id = ?`).get(groupId, botId);
  if (!group) {
    res.status(404).json({ error: 'Grupo no encontrado en este bot.' });
    return;
  }

  const name = sanitizeText(req.body?.member_name, 40);
  const number = sanitizePhone(req.body?.member_number);
  const role = ['owner', 'admin', 'miembro'].includes(req.body?.member_role) ? req.body.member_role : 'miembro';
  if (!name || !number) {
    res.status(400).json({ error: 'Ingresa nombre y número válido del usuario.' });
    return;
  }

  db.prepare(
    `INSERT OR REPLACE INTO drix_group_members (group_id, member_name, member_number, member_role)
     VALUES (?, ?, ?, ?)`
  ).run(groupId, name, number, role);

  res.status(201).json({ ok: true });
});

router.delete('/my-bots/:id/groups/:groupId', requireAuth, (req, res) => {
  const botId = Number(req.params.id);
  const groupId = Number(req.params.groupId);
  const bot = assertBotOwnershipOrOwner(req, res, botId);
  if (!bot) return;

  db.prepare(`DELETE FROM drix_groups WHERE id = ? AND bot_id = ?`).run(groupId, botId);
  res.json({ ok: true });
});

// ---------- PRINCIPAL OWNERS ADMIN ROUTES (ONLY 2 OWNERS) ----------
router.get('/admin/overview', requireAuth, requireOwner, (_req, res) => {
  const official = getOfficialBot();
  const totalUsers = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM drix_users`).get()?.cnt || 0);
  const totalBots = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM drix_bots`).get()?.cnt || 0);
  const totalGroups = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM drix_groups`).get()?.cnt || 0);
  const totalPayments = Number(db.prepare(`SELECT COALESCE(SUM(amount_usd), 0) AS total FROM drix_payments`).get()?.total || 0);

  res.json({
    stats: { totalUsers, totalBots, totalGroups, totalPayments },
    officialBot: serializeBot(official, { includePrivate: true }),
    settings: getAllSettingsMap()
  });
});

router.patch('/admin/official-bot', requireAuth, requireOwner, (req, res) => {
  const official = getOfficialBot();
  if (!official) {
    res.status(404).json({ error: 'Bot oficial no encontrado.' });
    return;
  }

  const nextName = req.body?.bot_name !== undefined ? sanitizeText(req.body.bot_name, 48) : official.bot_name;
  const nextStatus = ['online', 'offline'].includes(req.body?.status) ? req.body.status : official.status;

  const avatarCheck = validateImageInput(req.body?.avatar_data);
  if (!avatarCheck.valid) {
    res.status(400).json({ error: avatarCheck.error });
    return;
  }
  const bannerCheck = validateImageInput(req.body?.menu_banner_data);
  if (!bannerCheck.valid) {
    res.status(400).json({ error: bannerCheck.error });
    return;
  }

  const nextAvatar = avatarCheck.skip ? official.avatar_data : avatarCheck.value;
  const nextBanner = bannerCheck.skip ? official.menu_banner_data : bannerCheck.value;

  db.prepare(
    `UPDATE drix_bots
     SET bot_name = ?, status = ?, avatar_data = ?, menu_banner_data = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(nextName, nextStatus, nextAvatar, nextBanner, official.id);

  res.json({
    ok: true,
    officialBot: serializeBot(getOfficialBot(), { includePrivate: true })
  });
});

router.post('/admin/official-bot/restart', requireAuth, requireOwner, (_req, res) => {
  const official = getOfficialBot();
  if (!official) {
    res.status(404).json({ error: 'Bot oficial no encontrado.' });
    return;
  }
  db.prepare(
    `UPDATE drix_bots SET status = 'online', last_restart_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`
  ).run(official.id);
  res.json({
    ok: true,
    message: 'Bot oficial DRIX reiniciado correctamente.',
    officialBot: serializeBot(getOfficialBot(), { includePrivate: true })
  });
});

router.patch('/admin/settings', requireAuth, requireOwner, (req, res) => {
  const allowedKeys = [
    'prefix',
    'anti_spam_enabled',
    'allow_registrations',
    'maintenance_mode',
    'max_subbots_per_user',
    'monthly_price_usd',
    'welcome_message',
    'official_bio'
  ];

  const upsert = db.prepare(
    `INSERT INTO drix_settings (key, value, updated_at, updated_by)
     VALUES (?, ?, datetime('now'), ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now'), updated_by = excluded.updated_by`
  );

  for (const key of allowedKeys) {
    if (req.body?.[key] === undefined) continue;
    let val = String(req.body[key]).trim();
    if (key === 'prefix') val = val.slice(0, 3) || '#';
    if (['anti_spam_enabled', 'allow_registrations', 'maintenance_mode'].includes(key)) {
      val = val === 'true' || req.body[key] === true ? 'true' : 'false';
    }
    if (key === 'max_subbots_per_user') {
      val = String(Math.max(1, Math.min(20, Number(val) || 3)));
    }
    if (key === 'monthly_price_usd') {
      val = String(Math.max(1, Math.min(500, Number(val) || 5)));
    }
    if (key === 'welcome_message' || key === 'official_bio') {
      val = sanitizeText(val, 240);
    }
    upsert.run(key, val, req.user.id);
  }

  res.json({ ok: true, settings: getAllSettingsMap() });
});

router.get('/admin/users', requireAuth, requireOwner, (_req, res) => {
  const rows = db
    .prepare(
      `SELECT u.id, u.email, u.name, u.role, u.status, u.created_at, u.last_login_at,
              (SELECT COUNT(*) FROM drix_bots b WHERE b.owner_user_id = u.id) AS bot_count
       FROM drix_users u
       ORDER BY CASE u.role WHEN 'owner' THEN 0 ELSE 1 END, u.id DESC`
    )
    .all();
  res.json({ users: rows });
});

router.patch('/admin/users/:id', requireAuth, requireOwner, (req, res) => {
  const userId = Number(req.params.id);
  const target = db.prepare(`SELECT id, role FROM drix_users WHERE id = ?`).get(userId);
  if (!target) {
    res.status(404).json({ error: 'Usuario no encontrado.' });
    return;
  }
  if (target.role === 'owner') {
    res.status(403).json({ error: 'No se puede suspender a ninguno de los 2 owners principales.' });
    return;
  }
  const status = req.body?.status === 'suspended' ? 'suspended' : 'active';
  db.prepare(`UPDATE drix_users SET status = ? WHERE id = ?`).run(status, userId);
  res.json({ ok: true, user: getSafeUserById(userId) });
});

router.get('/admin/all-bots', requireAuth, requireOwner, (_req, res) => {
  const rows = db.prepare(`SELECT * FROM drix_bots ORDER BY is_official DESC, id DESC`).all();
  res.json({ bots: rows.map((r) => serializeBot(r, { includePrivate: true })) });
});

router.get('/admin/payments', requireAuth, requireOwner, (_req, res) => {
  const rows = db
    .prepare(
      `SELECT p.*, u.name AS user_name, b.bot_name
       FROM drix_payments p
       INNER JOIN drix_users u ON u.id = p.user_id
       INNER JOIN drix_bots b ON b.id = p.bot_id
       ORDER BY p.id DESC
       LIMIT 100`
    )
    .all();
  res.json({ payments: rows });
});

export default router;
