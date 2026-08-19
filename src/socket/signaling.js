const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');

// ─── In-memory state ──────────────────────────────────────────────────────────
const waitingQueue  = [];           // [{ socketId, userId, userUuid, name, gender }]
const activeRooms   = new Map();    // roomId -> { user1, user2, startedAt, sessionUuid }
const userSocketMap = new Map();    // userId -> socketId  (latest socket per user)

// ─── Helpers ──────────────────────────────────────────────────────────────────
function removeFromQueue(socketId) {
  const idx = waitingQueue.findIndex(u => u.socketId === socketId);
  if (idx !== -1) {
    waitingQueue.splice(idx, 1);
    return true;
  }
  return false;
}

function findUserRoom(socketId) {
  for (const [roomId, room] of activeRooms) {
    if (room.user1.socketId === socketId || room.user2.socketId === socketId) {
      return { roomId, room };
    }
  }
  return null;
}

function logState(label) {
  console.log(`\n📊 [${label}]`);
  console.log(`   Queue (${waitingQueue.length}):`, waitingQueue.map(u => u.name));
  console.log(`   Rooms (${activeRooms.size}):`, [...activeRooms.keys()].map(id => id.slice(0, 8)));
  console.log(`   Online (${userSocketMap.size}):`, [...userSocketMap.keys()]);
  console.log('');
}

async function getBlockedIds(userId) {
  try {
    const [rows] = await pool.query(
      'SELECT blocked_id FROM blocked_users WHERE blocker_id = ?',
      [userId]
    );
    return new Set(rows.map(r => r.blocked_id));
  } catch {
    return new Set();
  }
}

async function saveSession(user1Id, user2Id, sessionUuid, durationSec, endedById) {
  try {
    // Update the existing session row (inserted when match was made)
    await pool.query(
      `UPDATE sessions 
       SET ended_at = NOW(), duration_sec = ?, ended_by = ?
       WHERE session_uuid = ?`,
      [durationSec, endedById, sessionUuid]
    );
    await pool.query(
      `UPDATE user_stats 
       SET total_sessions = total_sessions + 1,
           total_time_sec = total_time_sec + ?
       WHERE user_id IN (?, ?)`,
      [durationSec, user1Id, user2Id]
    );
    if (endedById) {
      const otherId = endedById === user1Id ? user2Id : user1Id;
      await pool.query('UPDATE user_stats SET skips_given    = skips_given    + 1 WHERE user_id = ?', [endedById]);
      await pool.query('UPDATE user_stats SET skips_received = skips_received + 1 WHERE user_id = ?', [otherId]);
    }
  } catch (err) {
    console.error('❌ saveSession error:', err.message);
  }
}

// ─── Main setup ───────────────────────────────────────────────────────────────
function setupSignaling(io) {

  // ── JWT auth middleware ──────────────────────────────────────────────────────
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token
                 || socket.handshake.query?.token;

      if (!token) {
        console.warn('⚠️  Socket connection rejected — no token');
        return next(new Error('Authentication required'));
      }

      let decoded;
      try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
      } catch (e) {
        console.warn('⚠️  Socket connection rejected — bad token:', e.message);
        return next(new Error('Invalid token'));
      }

      const [rows] = await pool.query(
        'SELECT id, uuid, name, gender, is_banned FROM users WHERE id = ? AND is_active = TRUE',
        [decoded.userId]
      );

      if (!rows.length) {
        console.warn('⚠️  Socket connection rejected — user not found:', decoded.userId);
        return next(new Error('User not found'));
      }

      if (rows[0].is_banned) {
        console.warn('⚠️  Socket connection rejected — user banned:', rows[0].name);
        return next(new Error('User is banned'));
      }

      socket.user = rows[0];
      console.log(`✅ Socket auth OK — ${rows[0].name} (userId: ${rows[0].id})`);
      next();
    } catch (err) {
      console.error('❌ Socket auth error:', err.message);
      next(new Error('Auth error'));
    }
  });

  // ── Connection ───────────────────────────────────────────────────────────────
  io.on('connection', (socket) => {
    const user = socket.user;
    console.log(`\n🔌 CONNECTED: ${user.name} | socket: ${socket.id}`);

    // If same user reconnects with new socket, clean up old socket from queue
    const oldSocketId = userSocketMap.get(user.id);
    if (oldSocketId && oldSocketId !== socket.id) {
      console.log(`   ♻️  ${user.name} had old socket ${oldSocketId} — cleaning up`);
      removeFromQueue(oldSocketId);
    }

    userSocketMap.set(user.id, socket.id);
    logState('CONNECTED');

    // ── find_match ─────────────────────────────────────────────────────────────
    socket.on('find_match', async () => {
      console.log(`\n🔍 find_match from: ${user.name} (socket: ${socket.id})`);

      // Clean up any existing room this socket is in
      const existingRoom = findUserRoom(socket.id);
      if (existingRoom) {
        console.log(`   Ending existing room: ${existingRoom.roomId.slice(0, 8)}`);
        activeRooms.delete(existingRoom.roomId);
        const dur = Math.floor((Date.now() - existingRoom.room.startedAt) / 1000);
        await saveSession(
          existingRoom.room.user1.userId,
          existingRoom.room.user2.userId,
          existingRoom.room.sessionUuid,
          dur, user.id
        );
      }

      // Remove from queue if already there
      removeFromQueue(socket.id);

      // Get blocked list
      const blockedIds = await getBlockedIds(user.id);

      // Find eligible partner in queue
      const partnerIdx = waitingQueue.findIndex(
        w => w.userId !== user.id && !blockedIds.has(w.userId)
      );

      console.log(`   Queue before match attempt:`, waitingQueue.map(u => `${u.name}(${u.socketId.slice(0,6)})`));
      console.log(`   Partner found at index: ${partnerIdx}`);

      if (partnerIdx === -1) {
        // No partner — join queue
        waitingQueue.push({
          socketId: socket.id,
          userId:   user.id,
          userUuid: user.uuid,
          name:     user.name,
          gender:   user.gender,
        });
        socket.emit('waiting', { queueLength: waitingQueue.length });
        // If only this user is in queue, notify no one else is online
        if (waitingQueue.length === 1) {
          setTimeout(() => {
            const stillWaiting = waitingQueue.find(u => u.socketId === socket.id);
            if (stillWaiting) socket.emit('no_users_online');
          }, 8000);
        }
        console.log(`   ⏳ ${user.name} added to queue. Queue size: ${waitingQueue.length}`);
      } else {
        // Partner found — match!
        const partner    = waitingQueue.splice(partnerIdx, 1)[0];
        const roomId     = uuidv4();
        const sessionUuid = uuidv4();

        console.log(`   🎯 MATCHED: ${partner.name} <-> ${user.name}`);
        console.log(`   Room: ${roomId.slice(0, 8)}`);

        // Verify partner socket is still connected
        const partnerSocket = io.sockets.sockets.get(partner.socketId);
        if (!partnerSocket) {
          console.warn(`   ⚠️  Partner socket ${partner.socketId} is gone! Re-queuing ${user.name}`);
          // Partner disconnected — put current user in queue instead
          waitingQueue.push({
            socketId: socket.id,
            userId:   user.id,
            userUuid: user.uuid,
            name:     user.name,
            gender:   user.gender,
          });
          socket.emit('waiting', { queueLength: waitingQueue.length });
        // If only this user is in queue, notify no one else is online
        if (waitingQueue.length === 1) {
          setTimeout(() => {
            const stillWaiting = waitingQueue.find(u => u.socketId === socket.id);
            if (stillWaiting) socket.emit('no_users_online');
          }, 8000);
        }
          return;
        }

        // Create room
        activeRooms.set(roomId, {
          user1:       { socketId: partner.socketId, userId: partner.userId, userUuid: partner.userUuid, name: partner.name },
          user2:       { socketId: socket.id,        userId: user.id,        userUuid: user.uuid,        name: user.name },
          startedAt:   Date.now(),
          sessionUuid,
        });

        // Insert session into DB
        pool.query(
          'INSERT INTO sessions (session_uuid, user1_id, user2_id) VALUES (?, ?, ?)',
          [sessionUuid, partner.userId, user.id]
        ).catch(err => console.error('Session insert error:', err.message));

        // Notify partner (they are the initiator — they send the WebRTC offer)
        partnerSocket.emit('match_found', {
          roomId,
          sessionId:   sessionUuid,
          partner:     { id: user.uuid, name: user.name, gender: user.gender },
          isInitiator: true,
        });

        // Notify current user
        socket.emit('match_found', {
          roomId,
          sessionId:   sessionUuid,
          partner:     { id: partner.userUuid, name: partner.name, gender: partner.gender },
          isInitiator: false,
        });

        console.log(`   ✅ Both users notified of match`);
      }

      logState('AFTER find_match');
    });

    // ── WebRTC Signaling ───────────────────────────────────────────────────────
    socket.on('webrtc_offer', ({ roomId, offer }) => {
      console.log(`📡 webrtc_offer received | room: ${roomId} | from: ${user.name}`);
      console.log(`   Active rooms: [${[...activeRooms.keys()].map(k=>k.slice(0,8)).join(', ')}]`);

      const room = activeRooms.get(roomId);
      if (!room) {
        console.warn(`⚠️  webrtc_offer: room ${roomId} NOT FOUND in activeRooms!`);
        // Send error back to client so it knows
        socket.emit('webrtc_error', { message: 'Room not found', roomId });
        return;
      }
      const target = room.user1.socketId === socket.id ? room.user2.socketId : room.user1.socketId;
      console.log(`   Forwarding offer → ${target.slice(0,8)}`);
      io.to(target).emit('webrtc_offer', { offer, roomId });
    });

    socket.on('webrtc_answer', ({ roomId, answer }) => {
      console.log(`📡 webrtc_answer received | room: ${roomId} | from: ${user.name}`);
      const room = activeRooms.get(roomId);
      if (!room) {
        console.warn(`⚠️  webrtc_answer: room ${roomId} NOT FOUND`);
        return;
      }
      const target = room.user1.socketId === socket.id ? room.user2.socketId : room.user1.socketId;
      console.log(`   Forwarding answer → ${target.slice(0,8)}`);
      io.to(target).emit('webrtc_answer', { answer, roomId });
    });

    socket.on('ice_candidate', ({ roomId, candidate }) => {
      const room = activeRooms.get(roomId);
      if (!room) return;
      const target = room.user1.socketId === socket.id ? room.user2.socketId : room.user1.socketId;
      io.to(target).emit('ice_candidate', { candidate, roomId });
    });

    // ── Skip ──────────────────────────────────────────────────────────────────
    socket.on('skip', async () => {
      console.log(`\n⏭️  SKIP from: ${user.name}`);
      const result = findUserRoom(socket.id);
      if (result) {
        const { roomId, room } = result;
        activeRooms.delete(roomId);

        // Notify partner
        const partnerSocketId = room.user1.socketId === socket.id
          ? room.user2.socketId : room.user1.socketId;
        io.to(partnerSocketId).emit('partner_disconnected');

        const dur = Math.floor((Date.now() - room.startedAt) / 1000);
        await saveSession(room.user1.userId, room.user2.userId, room.sessionUuid, dur, user.id);
      }
      socket.emit('skipped');
      logState('AFTER skip');
    });

    // ── Stop ──────────────────────────────────────────────────────────────────
    socket.on('stop', async () => {
      console.log(`\n🛑 STOP from: ${user.name}`);
      const result = findUserRoom(socket.id);
      if (result) {
        const { roomId, room } = result;
        activeRooms.delete(roomId);
        const partnerSocketId = room.user1.socketId === socket.id
          ? room.user2.socketId : room.user1.socketId;
        io.to(partnerSocketId).emit('partner_disconnected');
        const dur = Math.floor((Date.now() - room.startedAt) / 1000);
        await saveSession(room.user1.userId, room.user2.userId, room.sessionUuid, dur, user.id);
      }
      removeFromQueue(socket.id);
      socket.emit('stopped');
      logState('AFTER stop');
    });

    // ── Disconnect ────────────────────────────────────────────────────────────
    socket.on('disconnect', async (reason) => {
      console.log(`\n❌ DISCONNECTED: ${user.name} | reason: ${reason}`);

      // Only clean up if this is the user's current socket
      // (prevents cleaning up if user reconnected with new socket)
      if (userSocketMap.get(user.id) === socket.id) {
        userSocketMap.delete(user.id);
      }

      removeFromQueue(socket.id);

      const result = findUserRoom(socket.id);
      if (result) {
        const { roomId, room } = result;
        activeRooms.delete(roomId);
        const partnerSocketId = room.user1.socketId === socket.id
          ? room.user2.socketId : room.user1.socketId;
        io.to(partnerSocketId).emit('partner_disconnected');
        const dur = Math.floor((Date.now() - room.startedAt) / 1000);
        await saveSession(room.user1.userId, room.user2.userId, room.sessionUuid, dur, null);
      }

      logState('AFTER disconnect');
    });
  });

  // ── Periodic health log ────────────────────────────────────────────────────
  setInterval(() => {
    logState('HEARTBEAT');
  }, 30000);
}

module.exports = { setupSignaling };