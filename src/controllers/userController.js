const bcrypt = require('bcryptjs');
const { validationResult } = require('express-validator');
const { pool } = require('../config/db');

// GET /api/users/profile
async function getProfile(req, res) {
  try {
    const [stats] = await pool.query('SELECT * FROM user_stats WHERE user_id = ?', [req.user.id]);
    return res.json({
      success: true,
      data: {
        id: req.user.uuid,
        name: req.user.name,
        email: req.user.email,
        gender: req.user.gender,
        avatarUrl: req.user.avatar_url,
        stats: stats[0] || {},
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

// PUT /api/users/profile
async function updateProfile(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { name, gender } = req.body;
  const updates = {};
  if (name) updates.name = name.trim();
  if (gender) updates.gender = gender;

  if (!Object.keys(updates).length) {
    return res.status(400).json({ success: false, message: 'No fields to update' });
  }

  try {
    const setClauses = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    await pool.query(
      `UPDATE users SET ${setClauses} WHERE id = ?`,
      [...Object.values(updates), req.user.id]
    );

    return res.json({ success: true, message: 'Profile updated', data: updates });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

// PUT /api/users/change-password
async function changePassword(req, res) {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ success: false, message: 'Both passwords required' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ success: false, message: 'New password must be 6+ characters' });
  }

  try {
    const [rows] = await pool.query('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
    const valid = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!valid) {
      return res.status(401).json({ success: false, message: 'Current password is incorrect' });
    }

    const hash = await bcrypt.hash(newPassword, 12);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, req.user.id]);
    await pool.query('DELETE FROM refresh_tokens WHERE user_id = ?', [req.user.id]);

    return res.json({ success: true, message: 'Password changed. Please login again.' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

// POST /api/users/avatar
async function uploadAvatar(req, res) {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No file uploaded' });
  }

  const avatarUrl = `/uploads/avatars/${req.file.filename}`;
  try {
    await pool.query('UPDATE users SET avatar_url = ? WHERE id = ?', [avatarUrl, req.user.id]);
    return res.json({ success: true, data: { avatarUrl } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

// POST /api/users/block
async function blockUser(req, res) {
  const { targetUuid } = req.body;
  if (!targetUuid) {
    return res.status(400).json({ success: false, message: 'Target user ID required' });
  }

  try {
    const [target] = await pool.query('SELECT id FROM users WHERE uuid = ?', [targetUuid]);
    if (!target.length) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const targetId = target[0].id;
    if (targetId === req.user.id) {
      return res.status(400).json({ success: false, message: 'Cannot block yourself' });
    }

    await pool.query(
      'INSERT IGNORE INTO blocked_users (blocker_id, blocked_id) VALUES (?, ?)',
      [req.user.id, targetId]
    );

    return res.json({ success: true, message: 'User blocked successfully' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

// POST /api/users/report
async function reportUser(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { targetUuid, reason, description, sessionUuid } = req.body;

  try {
    const [target] = await pool.query('SELECT id FROM users WHERE uuid = ?', [targetUuid]);
    if (!target.length) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const targetId = target[0].id;
    let sessionId = null;

    if (sessionUuid) {
      const [sess] = await pool.query('SELECT id FROM sessions WHERE session_uuid = ?', [sessionUuid]);
      if (sess.length) sessionId = sess[0].id;
    }

    await pool.query(
      'INSERT INTO reports (reporter_id, reported_id, session_id, reason, description) VALUES (?, ?, ?, ?, ?)',
      [req.user.id, targetId, sessionId, reason, description || null]
    );

    // Update stats
    await pool.query(
      'UPDATE user_stats SET reports_made = reports_made + 1 WHERE user_id = ?',
      [req.user.id]
    );
    await pool.query(
      'UPDATE user_stats SET reports_received = reports_received + 1 WHERE user_id = ?',
      [targetId]
    );

    return res.json({ success: true, message: 'Report submitted. Thank you.' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

// GET /api/users/sessions
async function getSessionHistory(req, res) {
  const page = parseInt(req.query.page) || 1;
  const limit = Math.min(parseInt(req.query.limit) || 20, 50);
  const offset = (page - 1) * limit;

  try {
    const [sessions] = await pool.query(
      `SELECT s.session_uuid, s.started_at, s.ended_at, s.duration_sec,
              u.uuid as partner_uuid, u.name as partner_name, u.avatar_url as partner_avatar
       FROM sessions s
       JOIN users u ON u.id = IF(s.user1_id = ?, s.user2_id, s.user1_id)
       WHERE s.user1_id = ? OR s.user2_id = ?
       ORDER BY s.started_at DESC
       LIMIT ? OFFSET ?`,
      [req.user.id, req.user.id, req.user.id, limit, offset]
    );

    return res.json({ success: true, data: { sessions, page, limit } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}

module.exports = { getProfile, updateProfile, changePassword, uploadAvatar, blockUser, reportUser, getSessionHistory };
