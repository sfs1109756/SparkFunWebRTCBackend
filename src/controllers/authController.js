const bcrypt = require('bcryptjs');
const jwt    = require('jsonwebtoken');
const { v4: uuidv4 }          = require('uuid');
const { validationResult }    = require('express-validator');
const { pool }                = require('../config/db');

// ── Token generator ───────────────────────────────────────────────────────────
function generateTokens(userId) {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is not set in .env file');
  }
  const accessToken = jwt.sign(
    { userId },
    process.env.JWT_SECRET,
    { expiresIn: '15m' }
  );
  const refreshToken = jwt.sign(
    { userId, type: 'refresh' },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
  return { accessToken, refreshToken };
}

// ── Helper: detailed error logging ───────────────────────────────────────────
function logError(context, err) {
  console.error(`\n❌ [${context}] Error:`);
  console.error('   Message :', err.message);
  console.error('   Code    :', err.code    || 'N/A');
  console.error('   SQL     :', err.sql     || 'N/A');
  console.error('   Stack   :', err.stack?.split('\n')[1]?.trim() || 'N/A');
}

// ── POST /api/auth/register ───────────────────────────────────────────────────
async function register(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { name, email, password, gender } = req.body;

  try {
    // Check duplicate email
    const [existing] = await pool.query(
      'SELECT id FROM users WHERE email = ?',
      [email.toLowerCase().trim()]
    );
    if (existing.length) {
      return res.status(409).json({ success: false, message: 'Email already registered' });
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, 12);
    const uuid         = uuidv4();

    // Insert user
    const [result] = await pool.query(
      'INSERT INTO users (uuid, name, email, password_hash, gender) VALUES (?, ?, ?, ?, ?)',
      [uuid, name.trim(), email.toLowerCase().trim(), passwordHash, gender || 'prefer_not']
    );
    const userId = result.insertId;

    // Create stats row
    await pool.query(
      'INSERT INTO user_stats (user_id) VALUES (?)',
      [userId]
    );

    // Generate tokens
    const { accessToken, refreshToken } = generateTokens(userId);

    // Store refresh token
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await pool.query(
      'INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (?, ?, ?)',
      [userId, refreshToken, expiresAt]
    );

    console.log(`✅ Registered: ${name} (${email})`);

    return res.status(201).json({
      success: true,
      message: 'Account created successfully',
      data: {
        user: {
          id:       uuid,
          name:     name.trim(),
          email:    email.toLowerCase().trim(),
          gender:   gender || 'prefer_not',
          avatarUrl:null,
        },
        accessToken,
        refreshToken,
      },
    });
  } catch (err) {
    logError('register', err);

    // MySQL duplicate key
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'Email already registered' });
    }
    return res.status(500).json({ success: false, message: 'Server error during registration' });
  }
}

// ── POST /api/auth/login ──────────────────────────────────────────────────────
async function login(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { email, password } = req.body;

  try {
    // Validate inputs exist
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    // Find user
    const [rows] = await pool.query(
      `SELECT id, uuid, name, email, password_hash, avatar_url, gender, is_banned, ban_reason
       FROM users
       WHERE email = ? AND is_active = TRUE`,
      [email.toLowerCase().trim()]
    );

    if (!rows.length) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const user = rows[0];

    // Check ban
    if (user.is_banned) {
      return res.status(403).json({
        success: false,
        message: `Account suspended: ${user.ban_reason || 'Contact support'}`,
      });
    }

    // Verify password
    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    // Generate tokens
    const { accessToken, refreshToken } = generateTokens(user.id);

    // Clean expired refresh tokens
    await pool.query(
      'DELETE FROM refresh_tokens WHERE user_id = ? AND expires_at < NOW()',
      [user.id]
    );

    // Store new refresh token
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await pool.query(
      'INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (?, ?, ?)',
      [user.id, refreshToken, expiresAt]
    );

    // Update last seen
    pool.query(
      'UPDATE users SET last_seen_at = NOW() WHERE id = ?',
      [user.id]
    ).catch(() => {});   // non-critical, don't await

    console.log(`✅ Login: ${user.name} (${user.email})`);

    return res.json({
      success: true,
      message: 'Login successful',
      data: {
        user: {
          id:        user.uuid,
          name:      user.name,
          email:     user.email,
          gender:    user.gender,
          avatarUrl: user.avatar_url,
        },
        accessToken,
        refreshToken,
      },
    });
  } catch (err) {
    logError('login', err);
    return res.status(500).json({ success: false, message: 'Server error during login' });
  }
}

// ── POST /api/auth/refresh ────────────────────────────────────────────────────
async function refreshToken(req, res) {
  const { refreshToken } = req.body;
  if (!refreshToken) {
    return res.status(400).json({ success: false, message: 'Refresh token required' });
  }

  try {
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, process.env.JWT_SECRET);
    } catch (e) {
      return res.status(401).json({ success: false, message: 'Invalid or expired refresh token' });
    }

    if (decoded.type !== 'refresh') {
      return res.status(401).json({ success: false, message: 'Invalid token type' });
    }

    const [rows] = await pool.query(
      'SELECT id FROM refresh_tokens WHERE token = ? AND user_id = ? AND expires_at > NOW()',
      [refreshToken, decoded.userId]
    );

    if (!rows.length) {
      return res.status(401).json({ success: false, message: 'Refresh token expired or revoked' });
    }

    const { accessToken, refreshToken: newRefreshToken } = generateTokens(decoded.userId);

    // Rotate token
    await pool.query('DELETE FROM refresh_tokens WHERE token = ?', [refreshToken]);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await pool.query(
      'INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (?, ?, ?)',
      [decoded.userId, newRefreshToken, expiresAt]
    );

    return res.json({
      success: true,
      data: { accessToken, refreshToken: newRefreshToken },
    });
  } catch (err) {
    logError('refreshToken', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

// ── POST /api/auth/logout ─────────────────────────────────────────────────────
async function logout(req, res) {
  const { refreshToken } = req.body;
  if (refreshToken) {
    await pool.query(
      'DELETE FROM refresh_tokens WHERE token = ?',
      [refreshToken]
    ).catch(() => {});
  }
  return res.json({ success: true, message: 'Logged out successfully' });
}

// ── GET /api/auth/me ──────────────────────────────────────────────────────────
async function getMe(req, res) {
  try {
    const [stats] = await pool.query(
      'SELECT * FROM user_stats WHERE user_id = ?',
      [req.user.id]
    );
    return res.json({
      success: true,
      data: {
        user: {
          id:        req.user.uuid,
          name:      req.user.name,
          email:     req.user.email,
          gender:    req.user.gender,
          avatarUrl: req.user.avatar_url,
        },
        stats: stats[0] || {},
      },
    });
  } catch (err) {
    logError('getMe', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

module.exports = { register, login, refreshToken, logout, getMe };