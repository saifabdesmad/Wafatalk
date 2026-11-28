import { randomUUID } from 'node:crypto';
import { Server as SocketIOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { prisma } from '../database/prisma.js';
import { MessagesService } from '../modules/messages/messages.service.js';
import { ConversationsService } from '../modules/conversations/conversations.service.js';
import { SalonsService } from '../modules/salons/salons.service.js';
import { UsersService } from '../modules/users/users.service.js';
import { resolveAvatarUrl } from '../utils/avatar.js';

function getSocketClientIp(socket: any): string {
  const forwarded = socket.handshake?.headers?.['x-forwarded-for'];
  if (forwarded) {
    const list = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const ip = list.split(',')[0].trim();
    if (ip) return ip.replace('::ffff:', '');
  }
  return (socket.handshake?.address || '127.0.0.1').replace('::ffff:', '');
}

export interface SalonGiftToken {
  giftType: string;
  icon: string;
  name: string;
  senderId: string;
  senderName: string;
  timestamp: string;
}

const GIFT_META_MAP: Record<string, { icon: string; name: string }> = {
  coffee: { icon: '☕', name: 'Café Douceur' },
  croissant: { icon: '🥐', name: 'Croissant Chaud' },
  heart: { icon: '💖', name: 'Coup de Cœur' },
  bubble_tea: { icon: '🧋', name: 'Boba Tea Festif' },
  cocktail: { icon: '🍹', name: 'Cocktail Sunset' },
  star: { icon: '⭐', name: 'Étoile Filante' },
  playlist: { icon: '🎵', name: 'Mixtape Secrète' },
  chocolates: { icon: '🍫', name: 'Boîte de Pralines' },
  red_rose: { icon: '🌹', name: 'Rose Éternelle' },
  cinema_tickets: { icon: '🍿', name: 'Soirée Ciné Popcorn' },
  magic_box: { icon: '🎁', name: 'Coffret Mystère' },
  rooftop_date: { icon: '🌃', name: 'Rendez-vous Rooftop' },
  candle_dinner: { icon: '🕯️', name: 'Dîner aux Chandelles' },
  museum_pass: { icon: '🎨', name: 'Échappée Musée & Expo' },
  vip_crown: { icon: '👑', name: 'Couronne Prestige' },
  stargazing: { icon: '🔭', name: 'Nuit sous les Étoiles' },
  hot_air_balloon: { icon: '🎈', name: 'Vol en Montgolfière' },
  diamond: { icon: '💎', name: 'Diamant Éternel' },
  rocket: { icon: '🚀', name: 'Fusée Stellaire' },
  island_trip: { icon: '🏝️', name: 'Escapade Sur Île Privée' },
};

// Salon Participants Tracker: salonId -> Map<userId, SalonParticipant>
export interface SalonParticipant {
  userId: string;
  socketId: string;
  username: string;
  displayName: string;
  avatarUrl?: string;
  country?: string;
  role: string;
  badgeType?: 'OWNER' | 'ADMIN' | 'SUPERADMIN' | 'USER';
  isMuted: boolean;
  isSpeaking: boolean;
  isCameraOn: boolean;
  isScreenSharing: boolean;
  receivedGifts?: SalonGiftToken[];
  joinedAt: Date;
  ipAddress?: string;
}

export const salonParticipants = new Map<string, Map<string, SalonParticipant>>();
export const socketSalons = new Map<string, Set<string>>();

/**
 * Propagate user profile & avatar updates to all active salon rosters and their connected members
 */
export function updateUserInActiveSalons(
  io: any,
  userId: string,
  updates: { avatarUrl?: string | null; displayName?: string | null; country?: string | null }
) {
  if (!io || !userId) return;
  for (const [salonId, salonMap] of salonParticipants.entries()) {
    if (salonMap.has(userId)) {
      const participant = salonMap.get(userId)!;
      if (updates.avatarUrl) participant.avatarUrl = updates.avatarUrl;
      if (updates.displayName) participant.displayName = updates.displayName;
      if (updates.country) participant.country = updates.country;

      io.to(`salon:${salonId}`).emit('salon:participant_updated', {
        salonId,
        participant,
      });
    }
  }
}

export function setupSocketServer(server: any, jwtVerify: (token: string) => any) {
  const salonInvites = new Map<string, {
    id: string; salonId: string; name: string; isPrivate: boolean;
    senderId: string; senderName: string; friendId: string;
  }>();
  const allowedOrigins = env.FRONTEND_URL.split(',').map((u) => u.trim());

  const io = new SocketIOServer(server, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin) || env.NODE_ENV === 'development') {
          callback(null, true);
        } else {
          callback(null, true); // Permissive in dev
        }
      },
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  // Setup Redis Adapter if enabled for horizontal clustering
  if (env.ENABLE_REDIS) {
    try {
      const pubClient = new Redis(env.REDIS_URL);
      const subClient = pubClient.duplicate();
      io.adapter(createAdapter(pubClient, subClient));
      console.log('📡 Socket.IO Redis Adapter connected for horizontal clustering!');
    } catch (err) {
      console.warn('⚠️ Could not connect to Redis for Socket.IO. Running with local memory adapter:', err);
    }
  } else {
    console.log('⚡ Socket.IO running with ultra-fast local memory adapter (Single Node / Dev).');
  }

  // Active Calls Tracker: callId -> Call Details
  const activeCalls = new Map<
    string,
    {
      callId: string;
      conversationId: string;
      callerId: string;
      receiverId: string;
      type: 'audio' | 'video';
      status: 'RINGING' | 'CONNECTED';
      startedAt: Date;
    }
  >();

  // Map user to active callId
  const userActiveCall = new Map<string, string>();

  // Map callId to 45s ringing timeout timer
  const callTimeoutTimers = new Map<string, NodeJS.Timeout>();

  // Active Online Users Tracker (Set of userIds currently connected via active sockets)
  const onlineUserIds = new Set<string>();

  // Socket Authentication Middleware
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token || socket.handshake.query?.token;
      if (!token) {
        socket.data.user = {
          id: 'guest-' + socket.id.slice(0, 5),
          displayName: 'Visiteur',
          username: 'guest',
        };
        return next();
      }

      const decoded = jwtVerify(token as string);
      const targetId = decoded.id || decoded.userId;
      const user = await prisma.user.findUnique({
        where: { id: targetId },
        select: { id: true, username: true, displayName: true, avatarUrl: true, country: true, role: true },
      });

      if (!user) return next(new Error('Utilisateur non trouvé'));

      user.avatarUrl = resolveAvatarUrl(user.avatarUrl, user.displayName || user.username);
      socket.data.user = user;
      next();
    } catch (err) {
      next(new Error('Authentification WebSocket invalide'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    console.log(`🔌 Client connected: ${user.displayName} (${socket.id})`);

    // Automatically join the user's private channel for direct notifications and signaling
    socket.join(`user:${user.id}`);

    // Track user presence in real-time set
    onlineUserIds.add(user.id);

    // Send the complete snapshot of currently online users to the newly connected client
    socket.emit('presence:initial', {
      onlineUserIds: Array.from(onlineUserIds),
    });

    // Broadcast user presence online to everyone
    io.emit('presence:update', {
      userId: user.id,
      status: 'online',
    });

    if (user.id && !user.id.startsWith('guest-')) {
      prisma.user.update({
        where: { id: user.id },
        data: { status: 'ONLINE' },
      }).catch(() => {});
    }

    // Support client manually requesting fresh online snapshot
    socket.on('presence:request_all', () => {
      socket.emit('presence:initial', {
        onlineUserIds: Array.from(onlineUserIds),
      });
    });

    // Real-time User Profile & Avatar Update Broadcast across WafaTalk
    socket.on('user:profile_update', async (data: { avatarUrl?: string; displayName?: string; bio?: string; country?: string; status?: string; socialStatus?: string }) => {
      try {
        if (!user.id) return;
        if (data.avatarUrl) {
          user.avatarUrl = data.avatarUrl;
          if (socket.data.user) socket.data.user.avatarUrl = data.avatarUrl;
        }
        if (data.displayName) {
          user.displayName = data.displayName;
          if (socket.data.user) socket.data.user.displayName = data.displayName;
        }
        if (data.country) {
          user.country = data.country;
          if (socket.data.user) socket.data.user.country = data.country;
        }

        // Persist to PostgreSQL via Prisma if registered user
        if (user.id && !user.id.startsWith('guest-')) {
          const updateData: any = {};
          if (data.avatarUrl) updateData.avatarUrl = data.avatarUrl;
          if (data.displayName) updateData.displayName = data.displayName;
          if (data.country) updateData.country = data.country;
          if (data.bio) updateData.bio = data.bio;
          if (data.socialStatus) updateData.socialStatus = data.socialStatus;
          if (Object.keys(updateData).length > 0) {
            await prisma.user.update({
              where: { id: user.id },
              data: updateData,
            }).catch(() => {});
          }
        }

        // Propagate to all active voice stage salon rooms
        updateUserInActiveSalons(io, user.id, {
          avatarUrl: user.avatarUrl,
          displayName: user.displayName,
          country: user.country,
        });

        // Broadcast to all connected clients across the entire application
        io.emit('user:profile_updated', {
          userId: user.id,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
          country: user.country,
          status: data.status || user.status || 'online',
          bio: data.bio || user.bio,
          socialStatus: data.socialStatus,
        });
      } catch (err) {
        console.warn('Error processing user:profile_update socket event:', err);
      }
    });

    // =========================================================================
    // 1. SALON ROOM EVENTS (PUBLIC & GROUP SALONS - MULTI-USER CHAT, AUDIO & VIDEO)
    // =========================================================================
    for (const invite of salonInvites.values()) {
      if (invite.friendId === user.id) socket.emit('salon:invite_received', invite);
    }

    socket.on('salon:invite_dismiss', (id) => {
      if (salonInvites.get(id)?.friendId === user.id) salonInvites.delete(id);
    });

    socket.on('salon:invite', async (payload, reply) => {
      if (typeof reply !== 'function') return;
      const { salonId, friendId } = payload || {};
      if (typeof salonId !== 'string' || typeof friendId !== 'string' ||
          friendId === user.id || !socket.rooms.has(`salon:${salonId}`)) {
        return reply({ error: 'Rejoignez le salon avant d’inviter un ami.' });
      }

      try {
        const directions = [{ userId: user.id, friendId }, { userId: friendId, friendId: user.id }];
        const [friendship, block, salon] = await Promise.all([
          prisma.friendship.findFirst({ where: { status: 'ACCEPTED', OR: directions } }),
          prisma.blockedUser.findFirst({ where: { OR: directions.map(pair => ({
            blockerId: pair.userId, blockedId: pair.friendId,
          })) } }),
          prisma.salon.findUnique({ where: { id: salonId }, select: { name: true, isPrivate: true } }),
        ]);
        if (!friendship || block || !salon || !socket.rooms.has(`salon:${salonId}`)) {
          return reply({ error: 'Cette invitation ne peut pas être envoyée.' });
        }

        const sent = [...salonInvites.values()].filter(invite => invite.senderId === user.id);
        const prior = sent.find(invite => invite.friendId === friendId && invite.salonId === salonId);
        if (prior) return reply({ ok: true });
        if (sent.length >= 30) return reply({ error: 'Trop d’invitations en attente.' });

        const id = randomUUID();
        const invite = { id, salonId, ...salon, senderId: user.id, senderName: user.displayName || user.username, friendId };
        salonInvites.set(id, invite);
        setTimeout(() => salonInvites.delete(id), 60 * 60 * 1000).unref();
        io.to(`user:${friendId}`).emit('salon:invite_received', invite);
        reply({ ok: true });
      } catch {
        reply({ error: 'Impossible d’envoyer l’invitation.' });
      }
    });

    socket.on('salon:join', async ({ salonId, accessCode, inviteToken, friendInviteId }) => {
      if (!salonId) return;

      const clientIp = getSocketClientIp(socket);

      // Verify access, bans, and private access codes
      try {
        const invite = salonInvites.get(friendInviteId);
        const invited = Boolean(invite && invite.friendId === user.id && invite.salonId === salonId);
        if (friendInviteId && !invited) throw new Error('INVITE_EXPIRED: Cette invitation a expiré.');
        const { salon, isOwner } = await SalonsService.checkAccess(
          salonId,
          user.id,
          clientIp,
          accessCode,
          inviteToken,
          invited
        );
        if (invited) salonInvites.delete(friendInviteId);

        const room = `salon:${salonId}`;
        socket.join(room);

        // Track socket salons for graceful disconnect cleanup
        if (!socketSalons.has(socket.id)) {
          socketSalons.set(socket.id, new Set());
        }
        socketSalons.get(socket.id)!.add(salonId);

        // Register participant in salon roster
        if (!salonParticipants.has(salonId)) {
          salonParticipants.set(salonId, new Map());
        }
        const salonMap = salonParticipants.get(salonId)!;

        // Resolve hierarchical salon role & badge
        const isSalonOwner = Boolean(isOwner || salon.ownerId === user.id);
        const isSuperAdmin = Boolean(user.role === 'SUPERADMIN' || user.role === 'ADMIN' || user.username === '@');
        const member = await prisma.salonMember.findUnique({
          where: { salonId_userId: { salonId, userId: user.id } },
        });
        const isSalonAdmin = Boolean(member?.role === 'ADMIN');

        let effectiveRole = 'Participant';
        let badgeType: 'OWNER' | 'ADMIN' | 'SUPERADMIN' | 'USER' = 'USER';

        if (isSalonOwner) {
          effectiveRole = 'Propriétaire';
          badgeType = 'OWNER';
        } else if (isSuperAdmin) {
          effectiveRole = 'SuperAdmin';
          badgeType = 'SUPERADMIN';
        } else if (isSalonAdmin) {
          effectiveRole = 'Admin';
          badgeType = 'ADMIN';
        }

        const existingParticipant = salonMap.get(user.id);
        const participant: SalonParticipant = {
          userId: user.id,
          socketId: socket.id,
          username: user.username,
          displayName: user.displayName || user.username || 'Membre WafaTalk',
          avatarUrl: resolveAvatarUrl(user.avatarUrl, user.displayName || user.username),
          country: user.country || 'FR',
          role: effectiveRole,
          badgeType,
          isMuted: false,
          isSpeaking: false,
          isCameraOn: false,
          isScreenSharing: false,
          receivedGifts: existingParticipant?.receivedGifts || [],
          joinedAt: new Date(),
          ipAddress: clientIp,
        };
        salonMap.set(user.id, participant);

        console.log(`🏠 ${user.displayName} joined ${room} (Role: ${effectiveRole}, IP: ${clientIp}, Total: ${salonMap.size})`);

        // 1. Dispatch full active roster to the newcomer
        const roster = Array.from(salonMap.values());
        socket.emit('salon:roster', {
          salonId,
          participants: roster,
          isOwner: isOwner || salon.ownerId === user.id,
          accessCode: (isOwner || salon.ownerId === user.id) ? salon.accessCode : undefined,
          inviteToken: salon.inviteToken,
        });

        // 2. Broadcast user joined event to other room members
        socket.to(room).emit('salon:user_joined', {
          salonId,
          participant,
          timestamp: new Date(),
        });
      } catch (err: any) {
        const msg = err.message || 'Accès refusé.';
        console.warn(`⛔ salon:join refused for ${user.username}: ${msg}`);
        if (msg.startsWith('BAN_IP')) {
          socket.emit('salon:join_error', {
            salonId,
            error: 'BAN_IP',
            message: 'Accès refusé : votre adresse IP est bannie de ce salon définitivement.',
          });
        } else if (msg.startsWith('BAN_USER')) {
          socket.emit('salon:join_error', {
            salonId,
            error: 'BAN_USER',
            message: 'Accès refusé : vous avez été banni de ce salon par l\'administrateur.',
          });
        } else if (msg.startsWith('INVALID_CODE')) {
          socket.emit('salon:join_error', {
            salonId,
            error: 'INVALID_CODE',
            message: 'Code d\'accès incorrect pour ce salon privé.',
          });
        } else if (msg.startsWith('PRIVATE_CODE_REQUIRED')) {
          socket.emit('salon:join_error', {
            salonId,
            error: 'PRIVATE_CODE_REQUIRED',
            message: 'Ce salon est privé. Veuillez saisir le code d\'accès pour entrer.',
          });
        } else {
          socket.emit('salon:join_error', {
            salonId,
            error: 'ACCESS_DENIED',
            message: msg,
          });
        }
      }
    });

    // Admin Salon Moderation Action (Mute, Cut Camera, Ban User, Ban IP)
    socket.on('salon:admin_action', async ({ salonId, targetUserId, action, reason }) => {
      if (!salonId || !targetUserId || !action) return;

      try {
        const salonMap = salonParticipants.get(salonId);
        const targetP = salonMap ? salonMap.get(targetUserId) : null;
        const targetIp = targetP?.ipAddress || '127.0.0.1';

        const res = await SalonsService.executeAdminAction(
          salonId,
          user.id,
          targetUserId,
          action,
          reason,
          targetIp
        );

        const room = `salon:${salonId}`;
        const targetName = res.targetUser?.displayName || targetP?.displayName || targetUserId;

        if (action === 'mute') {
          if (targetP) {
            targetP.isMuted = true;
            io.to(targetP.socketId).emit('salon:force_mute', {
              salonId,
              reason: reason || 'Votre micro a été coupé par l\'administrateur du salon.',
            });
            io.to(room).emit('salon:media_update', {
              salonId,
              userId: targetUserId,
              isMuted: true,
            });
          }
          io.to(room).emit('chat:message', {
            id: `sys-${Date.now()}`,
            salonId,
            userId: 'system',
            content: `🔇 L'administrateur a coupé le micro de ${targetName}.`,
            type: 'SYSTEM',
            createdAt: new Date(),
            user: { displayName: 'Modération WafaTalk', avatarUrl: 'assets/wafatalk-icon.png' },
          });
        } else if (action === 'unmute') {
          if (targetP) {
            targetP.isMuted = false;
            io.to(targetP.socketId).emit('salon:force_unmute', { salonId });
            io.to(room).emit('salon:media_update', {
              salonId,
              userId: targetUserId,
              isMuted: false,
            });
          }
        } else if (action === 'cut_camera') {
          if (targetP) {
            targetP.isCameraOn = false;
            io.to(targetP.socketId).emit('salon:force_cut_camera', {
              salonId,
              reason: reason || 'Votre caméra a été coupée par l\'administrateur du salon.',
            });
            io.to(room).emit('salon:media_update', {
              salonId,
              userId: targetUserId,
              isCameraOn: false,
            });
          }
          io.to(room).emit('chat:message', {
            id: `sys-${Date.now()}`,
            salonId,
            userId: 'system',
            content: `📹 L'administrateur a désactivé la caméra de ${targetName}.`,
            type: 'SYSTEM',
            createdAt: new Date(),
            user: { displayName: 'Modération WafaTalk', avatarUrl: 'assets/wafatalk-icon.png' },
          });
        } else if (action === 'ban_user' || action === 'ban_ip') {
          const isIpBan = action === 'ban_ip';
          const banMsg = isIpBan
            ? 'Votre adresse IP a été bannie définitivement de ce salon.'
            : 'Vous avez été banni de ce salon définitivement par l\'administrateur.';

          if (targetP) {
            io.to(targetP.socketId).emit('salon:banned', {
              salonId,
              banType: isIpBan ? 'IP' : 'USER',
              reason: banMsg,
            });

            const targetSocket = io.sockets.sockets.get(targetP.socketId);
            if (targetSocket) {
              targetSocket.leave(room);
            }

            if (salonMap) {
              salonMap.delete(targetUserId);
            }

            io.to(room).emit('salon:user_left', {
              salonId,
              userId: targetUserId,
              displayName: targetP.displayName,
              timestamp: new Date(),
            });
          }

          io.to(room).emit('chat:message', {
            id: `sys-${Date.now()}`,
            salonId,
            userId: 'system',
            content: `🚫 ${targetName} a été banni du salon (${isIpBan ? 'Bannissement IP' : 'Bannissement Compte'}).`,
            type: 'SYSTEM',
            createdAt: new Date(),
            user: { displayName: 'Modération WafaTalk', avatarUrl: 'assets/wafatalk-icon.png' },
          });
        } else if (action === 'kick') {
          const kickMsg = reason || 'Vous avez été expulsé de ce salon par l\'administrateur.';

          if (targetP) {
            io.to(targetP.socketId).emit('salon:kicked', {
              salonId,
              reason: kickMsg,
            });

            const targetSocket = io.sockets.sockets.get(targetP.socketId);
            if (targetSocket) {
              targetSocket.leave(room);
            }

            if (salonMap) {
              salonMap.delete(targetUserId);
            }

            io.to(room).emit('salon:user_left', {
              salonId,
              userId: targetUserId,
              displayName: targetP.displayName,
              timestamp: new Date(),
            });
          }

          io.to(room).emit('chat:message', {
            id: `sys-${Date.now()}`,
            salonId,
            userId: 'system',
            content: `👢 ${targetName} a été expulsé du salon par l'administrateur.`,
            type: 'SYSTEM',
            createdAt: new Date(),
            user: { displayName: 'Modération WafaTalk', avatarUrl: 'assets/wafatalk-icon.png' },
          });
        } else if (action === 'promote_admin' || action === 'revoke_admin') {
          const isPromote = action === 'promote_admin';
          const newRole = isPromote ? 'Admin' : 'Participant';
          const newBadge: 'ADMIN' | 'USER' = isPromote ? 'ADMIN' : 'USER';

          if (targetP) {
            targetP.role = newRole;
            targetP.badgeType = newBadge;
            io.to(targetP.socketId).emit('salon:role_changed', {
              salonId,
              role: newRole,
              badgeType: newBadge,
              message: isPromote
                ? '👑 Félicitations ! Vous avez été nommé Administrateur de ce salon.'
                : '🛡️ Votre statut d\'Administrateur a été révoqué.',
            });
          }

          io.to(room).emit('salon:role_update', {
            salonId,
            userId: targetUserId,
            role: newRole,
            badgeType: newBadge,
          });

          io.to(room).emit('chat:message', {
            id: `sys-${Date.now()}`,
            salonId,
            userId: 'system',
            content: isPromote
              ? `👑 ${targetName} a été nommé Administrateur du salon.`
              : `🛡️ Le statut Administrateur a été retiré à ${targetName}.`,
            type: 'SYSTEM',
            createdAt: new Date(),
            user: { displayName: 'Modération WafaTalk', avatarUrl: 'assets/wafatalk-icon.png' },
          });
        }

        socket.emit('salon:admin_action_success', {
          action,
          targetUserId,
          salonId,
          targetName,
        });
      } catch (err: any) {
        socket.emit('salon:admin_action_error', {
          salonId,
          message: err.message || 'Échec de l\'action d\'administration.',
        });
      }
    });

    socket.on('salon:leave', ({ salonId }) => {
      if (!salonId) return;
      const room = `salon:${salonId}`;
      socket.leave(room);

      if (socketSalons.has(socket.id)) {
        socketSalons.get(socket.id)!.delete(salonId);
      }

      const salonMap = salonParticipants.get(salonId);
      if (salonMap) {
        salonMap.delete(user.id);
        if (salonMap.size === 0) {
          salonParticipants.delete(salonId);
        }
      }

      console.log(`🚪 ${user.displayName} left ${room}`);

      socket.to(room).emit('salon:user_left', {
        salonId,
        userId: user.id,
        displayName: user.displayName,
        timestamp: new Date(),
      });
    });

    // Real-time Salon Media State Update (Mic Mute, Speaking Activity, Camera Toggle, Screen Share)
    socket.on('salon:media_state', ({ salonId, isMuted, isSpeaking, isCameraOn, isScreenSharing }) => {
      if (!salonId) return;
      const salonMap = salonParticipants.get(salonId);
      if (salonMap && salonMap.has(user.id)) {
        const p = salonMap.get(user.id)!;
        if (typeof isMuted === 'boolean') p.isMuted = isMuted;
        if (typeof isSpeaking === 'boolean') p.isSpeaking = isSpeaking;
        if (typeof isCameraOn === 'boolean') p.isCameraOn = isCameraOn;
        if (typeof isScreenSharing === 'boolean') p.isScreenSharing = isScreenSharing;
      }

      socket.to(`salon:${salonId}`).emit('salon:media_update', {
        salonId,
        userId: user.id,
        isMuted,
        isSpeaking,
        isCameraOn,
        isScreenSharing,
      });
    });

    // WebRTC Multi-Peer Mesh Signaling for Group Vocal & Video Calls
    socket.on('salon:signal', ({ salonId, targetUserId, signal }) => {
      if (!salonId || !targetUserId || !signal) return;
      const payload = {
        salonId,
        senderId: user.id,
        senderSocketId: socket.id,
        senderUser: {
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
        },
        signal,
      };

      // Deliver signal precisely once to the target user channel
      const targetRoom = io.sockets.adapter.rooms.get(`user:${targetUserId}`);
      if (targetRoom && targetRoom.size > 0) {
        io.to(`user:${targetUserId}`).emit('salon:signal', payload);
      } else {
        // Direct socket relay fallback if target user is not in user room
        const salonMap = salonParticipants.get(salonId);
        if (salonMap) {
          const targetP = salonMap.get(targetUserId);
          if (targetP && targetP.socketId && targetP.socketId !== socket.id) {
            io.to(targetP.socketId).emit('salon:signal', payload);
          }
        }
      }
    });

    // Group Salon Real-time Chat & Private In-Salon Whispers
    socket.on('chat:send', async ({ salonId, content, type, targetUserId }) => {
      try {
        if (!content || !content.trim()) return;

        const isWhisper = type === 'WHISPER' && Boolean(targetUserId);

        let targetUser: any = null;
        if (isWhisper) {
          const salonMap = salonParticipants.get(salonId);
          const p = salonMap?.get(targetUserId);
          if (p) {
            targetUser = {
              id: p.userId,
              username: p.username,
              displayName: p.displayName,
              avatarUrl: p.avatarUrl,
            };
          } else {
            const dbU = await prisma.user.findUnique({
              where: { id: targetUserId },
              select: { id: true, username: true, displayName: true, avatarUrl: true },
            });
            if (dbU) {
              targetUser = dbU;
            }
          }

          if (!targetUser) {
            return socket.emit('error', { message: 'Destinataire du message privé introuvable.' });
          }
        }

        const metadataStr = isWhisper
          ? JSON.stringify({
              whisperToId: targetUser.id,
              whisperToName: targetUser.displayName || targetUser.username,
            })
          : undefined;

        let message: any;
        try {
          message = await MessagesService.createMessage(
            salonId,
            user.id,
            content.trim(),
            isWhisper ? 'WHISPER' : (type || 'TEXT'),
            metadataStr
          );
        } catch (dbErr) {
          // If demo / unsaved salon, fallback to resilient in-memory message object
          message = {
            id: 'msg-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7),
            salonId,
            user: {
              id: user.id,
              username: user.username,
              displayName: user.displayName,
              avatarUrl: user.avatarUrl,
            },
            content: content.trim(),
            type: isWhisper ? 'WHISPER' : (type || 'TEXT'),
            metadata: metadataStr,
            whisperToId: targetUser?.id,
            whisperToName: targetUser?.displayName || targetUser?.username,
            time: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
            createdAt: new Date(),
          };
        }

        if (isWhisper) {
          message.isWhisper = true;
          message.whisperToId = targetUser.id;
          message.whisperToName = targetUser.displayName || targetUser.username;
          message.targetUser = targetUser;

          // Deliver strictly to the recipient and the sender - no one else in the salon
          io.to(`user:${targetUserId}`).emit('chat:message', message);
          io.to(`user:${user.id}`).emit('chat:message', message);
        } else {
          io.to(`salon:${salonId}`).emit('chat:message', message);
        }
      } catch (error) {
        socket.emit('error', { message: 'Erreur lors de l\'envoi du message' });
      }
    });

    socket.on('chat:typing', ({ salonId, isTyping }) => {
      if (!salonId) return;
      socket.to(`salon:${salonId}`).emit('chat:user_typing', {
        salonId,
        userId: user.id,
        displayName: user.displayName,
        isTyping,
      });
    });

    socket.on('voice:state', ({ salonId, isMuted, isSpeaking }) => {
      if (!salonId) return;
      socket.to(`salon:${salonId}`).emit('voice:update', {
        userId: user.id,
        isMuted,
        isSpeaking,
      });
    });

    // =========================================================================
    // 2. 1-ON-1 DIRECT MESSAGING (DMs)
    // =========================================================================
    socket.on('dm:join', ({ conversationId }) => {
      socket.join(`conv:${conversationId}`);
    });

    socket.on('dm:leave', ({ conversationId }) => {
      socket.leave(`conv:${conversationId}`);
    });

    socket.on('dm:send', async ({ conversationId, content, type, mediaUrl, mediaType, mediaName, mediaSize, viewMode }) => {
      try {
        const msgContent = (content || '').trim();
        const msgType = type || 'TEXT';

        // For text-only, ensure content is not empty
        if (msgType === 'TEXT' && !msgContent) return;

        const { message, targetUserId } = await ConversationsService.createDirectMessage(
          conversationId,
          user.id,
          msgContent,
          msgType,
          mediaUrl ? { mediaUrl, mediaType, mediaName, mediaSize: mediaSize ? Number(mediaSize) : undefined, viewMode: viewMode || 'PERMANENT' } : undefined
        );

        // Broadcast to everyone inside the conversation room
        io.to(`conv:${conversationId}`).emit('dm:message', message);

        // Also push notification to target user's personal channel in case they have not opened the modal
        io.to(`user:${targetUserId}`).emit('dm:notification', {
          conversationId,
          message,
        });

        // Companion Interactive Simulation for Demo Peers
        const targetRoom = io.sockets.adapter.rooms.get(`user:${targetUserId}`);
        const isTargetOnline = targetRoom && targetRoom.size > 0;

        if (!isTargetOnline && ['user-sarah', 'user-youssef', 'user-lina', 'user-karim'].includes(targetUserId)) {
          const peer = await prisma.user.findUnique({ where: { id: targetUserId } });
          if (peer) {
            setTimeout(() => {
              io.to(`conv:${conversationId}`).emit('dm:user_typing', {
                conversationId,
                userId: peer.id,
                displayName: peer.displayName,
                isTyping: true,
              });
            }, 800);

            setTimeout(async () => {
              io.to(`conv:${conversationId}`).emit('dm:user_typing', {
                conversationId,
                userId: peer.id,
                displayName: peer.displayName,
                isTyping: false,
              });

              // Only auto-reply to text messages
              if (msgType === 'TEXT') {
                const replies = [
                  `Salut ${user.displayName} ! Ravi de te parler dans ce salon privé ✨`,
                  `Je suis dispo pour un appel vocal ou vidéo quand tu veux ! 🎧🎙️`,
                  `Bien reçu ton message ! La connexion WafaTalk est super fluide 🚀`,
                  `Top ! Tout fonctionne parfaitement bien 👍`,
                ];
                const replyText = replies[Math.floor(Math.random() * replies.length)];

                const replyResult = await ConversationsService.createDirectMessage(
                  conversationId,
                  peer.id,
                  replyText,
                  'TEXT'
                );
                io.to(`conv:${conversationId}`).emit('dm:message', replyResult.message);
              }
            }, 2600);
          }
        }
      } catch (error: any) {
        socket.emit('error', { message: error.message || 'Erreur lors de l\'envoi du message privé' });
      }
    });

    socket.on('dm:typing', ({ conversationId, targetUserId, isTyping }) => {
      socket.to(`conv:${conversationId}`).emit('dm:user_typing', {
        conversationId,
        userId: user.id,
        displayName: user.displayName,
        isTyping,
      });
    });

    // One-view media reveal: notify the sender their media was opened
    socket.on('dm:one_view_opened', async ({ conversationId, messageId }) => {
      try {
        const result = await ConversationsService.markOneViewViewed(messageId, user.id);
        if (!result.alreadyViewed) {
          // Notify the conversation room (so sender knows it was opened)
          io.to(`conv:${conversationId}`).emit('dm:one_view_seen', {
            conversationId,
            messageId,
            viewedByUserId: user.id,
          });
        }
      } catch (e) {}
    });

    socket.on('dm:read', async ({ conversationId }) => {
      try {
        await ConversationsService.markMessagesAsRead(conversationId, user.id);
        socket.to(`conv:${conversationId}`).emit('dm:read_receipt', {
          conversationId,
          readByUserId: user.id,
        });
      } catch (error) {}
    });

    // =========================================================================
    // 2b. INTERACTIVE GIFT CELEBRATIONS & GRAPHIC MOTION BROADCAST
    // =========================================================================
    socket.on('gift:send', async (payload: {
      giftType: string;
      targetType?: 'salon' | 'friend' | 'all_friends';
      salonId?: string;
      receiverId?: string;
      customMessage?: string;
      costPoints?: number;
    }) => {
      try {
        const giftType = payload.giftType || 'coffee';
        const costPoints = Number(payload.costPoints) || 10;
        const customMessage = (payload.customMessage || '').trim() || null;
        const targetType = payload.targetType || (payload.salonId ? 'salon' : (payload.receiverId ? 'friend' : 'all_friends'));

        const senderData = {
          id: user.id,
          displayName: user.displayName || user.username || 'Ami WafaTalk',
          username: user.username,
          avatarUrl: user.avatarUrl || null,
          country: user.country || null,
        };

        // Case 1: Send in Salon (Broadcast to everyone in the room & persist badge on receiver's stage card)
        if (targetType === 'salon' && payload.salonId) {
          const salonMap = salonParticipants.get(payload.salonId);
          const giftMeta = GIFT_META_MAP[giftType] || { icon: '🎁', name: 'Cadeau WafaTalk' };
          const nowIso = new Date().toISOString();

          let receiverData: any = null;
          let receiverGifts: SalonGiftToken[] = [];

          if (payload.receiverId && payload.receiverId !== 'all') {
            const rec = await prisma.user.findUnique({
              where: { id: payload.receiverId },
              select: { id: true, displayName: true, username: true, avatarUrl: true },
            }).catch(() => null);
            const salonRec = salonMap?.get(payload.receiverId);
            if (rec) {
              receiverData = { ...rec, avatarUrl: resolveAvatarUrl(rec.avatarUrl, rec.displayName || rec.username) };
            } else if (salonRec) {
              receiverData = {
                id: salonRec.userId,
                displayName: salonRec.displayName,
                username: salonRec.username,
                avatarUrl: salonRec.avatarUrl || null,
              };
            }

            if (salonRec) {
              const token: SalonGiftToken = {
                giftType,
                icon: giftMeta.icon,
                name: giftMeta.name,
                senderId: user.id,
                senderName: senderData.displayName,
                timestamp: nowIso,
              };
              salonRec.receivedGifts = [token, ...(salonRec.receivedGifts || [])].slice(0, 12);
              receiverGifts = salonRec.receivedGifts;
            }
          }

          const giftPayload = {
            sender: senderData,
            receiver: receiverData,
            giftType,
            giftIcon: giftMeta.icon,
            giftName: giftMeta.name,
            costPoints,
            customMessage,
            salonId: payload.salonId,
            receiverGifts,
            timestamp: nowIso,
          };

          // Broadcast to everyone currently in the salon
          io.to(`salon:${payload.salonId}`).emit('salon:gift', giftPayload);

          // If individual receiver in salon, also notify their personal socket room
          if (payload.receiverId && payload.receiverId !== 'all') {
            io.to(`user:${payload.receiverId}`).emit('gift:received', {
              ...giftPayload,
              targetType: 'friend',
            });
          }

          // Persist to database if registered user
          if (user.id && !user.id.startsWith('guest-')) {
            try {
              await UsersService.sendGift(
                user.id,
                payload.salonId,
                giftType,
                costPoints,
                payload.receiverId && payload.receiverId !== 'all' ? payload.receiverId : undefined,
                customMessage || undefined
              );
            } catch (err) {
              console.warn('DB Gift log error:', err);
            }
          }
        }

        // Case 2: Send to a specific Friend (Direct Gift)
        else if (targetType === 'friend' && payload.receiverId) {
          const isBlocked = await prisma.blockedUser.findFirst({
            where: {
              OR: [
                { blockerId: user.id, blockedId: payload.receiverId },
                { blockerId: payload.receiverId, blockedId: user.id },
              ],
            },
          }).catch(() => null);
          if (isBlocked) return;

          const rec = await prisma.user.findUnique({
            where: { id: payload.receiverId },
            select: { id: true, displayName: true, username: true, avatarUrl: true },
          }).catch(() => null);

          const receiverData: any = rec || { id: payload.receiverId, displayName: 'Ami', username: 'ami', avatarUrl: null };

          const giftPayload = {
            sender: senderData,
            receiver: receiverData,
            giftType,
            costPoints,
            customMessage,
            targetType: 'friend',
            timestamp: new Date().toISOString(),
          };

          // Deliver directly to the friend's personal socket room
          io.to(`user:${payload.receiverId}`).emit('gift:received', giftPayload);

          // Companion auto-reply for demo peers
          if (['user-sarah', 'user-youssef', 'user-lina', 'user-karim'].includes(payload.receiverId)) {
            setTimeout(() => {
              const thankReplies = [
                `Merci beaucoup pour ce cadeau ! 💖 Ça me fait tellement plaisir.`,
                `Waaaw merci pour l'attention ! ✨ Tu es adorable.`,
                `Trop gentil de ta part ! Merci mille fois ! 🎁✨`,
              ];
              const randomReply = thankReplies[Math.floor(Math.random() * thankReplies.length)];
              io.to(`user:${user.id}`).emit('dm:notification', {
                conversationId: `conv-demo-${payload.receiverId}`,
                message: {
                  id: `msg-${Date.now()}`,
                  conversationId: `conv-demo-${payload.receiverId}`,
                  senderId: payload.receiverId,
                  sender: {
                    id: payload.receiverId,
                    displayName: receiverData.displayName,
                    username: receiverData.username || 'ami',
                    avatarUrl: receiverData.avatarUrl,
                  },
                  content: randomReply,
                  type: 'TEXT',
                  createdAt: new Date().toISOString(),
                },
              });
            }, 1800);
          }
        }

        // Case 3: Send to All Friends ("Tous mes amis")
        else if (targetType === 'all_friends') {
          let friendIds: string[] = [];
          if (user.id && !user.id.startsWith('guest-')) {
            const friendships = await prisma.friendship.findMany({
              where: {
                status: 'ACCEPTED',
                OR: [{ userId: user.id }, { friendId: user.id }],
              },
              select: { userId: true, friendId: true },
            }).catch(() => []);

            friendIds = friendships.map(f => f.userId === user.id ? f.friendId : f.userId);
          }

          // Also include demo companion peers
          const demoFriendIds = ['user-sarah', 'user-youssef', 'user-lina', 'user-karim'];
          const targetIds = Array.from(new Set([...friendIds, ...demoFriendIds]));

          targetIds.forEach(targetId => {
            if (targetId !== user.id) {
              io.to(`user:${targetId}`).emit('gift:received', {
                sender: senderData,
                receiver: { id: targetId, displayName: 'Vous' },
                giftType,
                costPoints,
                customMessage,
                targetType: 'all_friends',
                timestamp: new Date().toISOString(),
              });
            }
          });
        }
      } catch (err) {
        console.warn('Error handling gift:send socket event:', err);
      }
    });

    // =========================================================================
    // 3. 1-ON-1 WEBRTC CALLING SIGNALING (AUDIO & VIDEO)
    // =========================================================================

    // A. Start Call: Initiator invites recipient
    socket.on('call:start', async ({ targetUserId, conversationId, type }) => {
      try {
        if (!targetUserId || targetUserId === user.id) {
          return socket.emit('call:failed', { message: 'Destinataire invalide.' });
        }

        // Check block status & friendship & callsBlocked before allowing call
        const isSuperAdminCaller = Boolean(user.role === 'SUPERADMIN' || user.role === 'ADMIN' || user.username === '@');
        if (!isSuperAdminCaller) {
          const isBlocked = await prisma.blockedUser.findFirst({
            where: {
              OR: [
                { blockerId: user.id, blockedId: targetUserId },
                { blockerId: targetUserId, blockedId: user.id },
              ],
            },
          });
          if (isBlocked) {
            return socket.emit('call:failed', {
              reason: 'blocked',
              message: 'Impossible de passer cet appel.',
            });
          }

          const areFriends = await prisma.friendship.findFirst({
            where: {
              OR: [
                { userId: user.id, friendId: targetUserId, status: 'ACCEPTED' },
                { userId: targetUserId, friendId: user.id, status: 'ACCEPTED' },
              ],
            },
          });
          if (!areFriends) {
            return socket.emit('call:failed', {
              reason: 'not_friends',
              message: 'Vous devez être amis pour passer un appel.',
            });
          }

          // Check if recipient specifically muted/blocked calls from caller
          const recipientPref = await prisma.friendship.findUnique({
            where: { userId_friendId: { userId: targetUserId, friendId: user.id } },
            select: { callsBlocked: true },
          });
          if (recipientPref?.callsBlocked) {
            return socket.emit('call:failed', {
              reason: 'calls_blocked',
              message: 'Cet utilisateur n\'accepte pas les appels pour le moment.',
            });
          }
        }

        // Check if recipient is connected
        const targetRoom = io.sockets.adapter.rooms.get(`user:${targetUserId}`);
        const isOnline = (targetRoom && targetRoom.size > 0) || onlineUserIds.has(targetUserId);

        if (!isOnline) {
          const demoPeerIds = ['user-sarah', 'user-youssef', 'user-lina', 'user-karim'];
          const isDemoPeer = demoPeerIds.includes(targetUserId);
          if (!isDemoPeer) {
            const dbTarget = await prisma.user.findUnique({
              where: { id: targetUserId },
              select: { status: true },
            }).catch(() => null);

            if (!dbTarget || dbTarget.status === 'OFFLINE') {
              return socket.emit('call:failed', {
                reason: 'offline',
                message: 'Le correspondant est actuellement hors ligne.',
              });
            }
          }

          // Interactive Companion Mode for Seed/Demo Users
          const callType = (type || 'audio').toLowerCase() === 'video' ? 'VIDEO' : 'AUDIO';
          const callSession = await ConversationsService.createCallSession(
            conversationId,
            user.id,
            targetUserId,
            callType
          );

          const callId = callSession.id;
          activeCalls.set(callId, {
            callId,
            conversationId,
            callerId: user.id,
            receiverId: targetUserId,
            type: (type || 'audio').toLowerCase() === 'video' ? 'video' : 'audio',
            status: 'RINGING',
            startedAt: new Date(),
          });

          userActiveCall.set(user.id, callId);
          socket.join(`call:${callId}`);
          socket.emit('call:ringing', { callId });

          // Auto-answer after realistic ring delay (1.5s)
          setTimeout(async () => {
            const currentCall = activeCalls.get(callId);
            if (!currentCall || currentCall.status !== 'RINGING') return;
            currentCall.status = 'CONNECTED';

            const demoPeer = await prisma.user.findUnique({ where: { id: targetUserId } });
            socket.emit('call:accepted', {
              callId,
              isDemoPeer: true,
              receiver: {
                id: targetUserId,
                username: demoPeer?.username || 'contact',
                displayName: demoPeer?.displayName || 'Ami WafaTalk',
                avatarUrl: demoPeer?.avatarUrl,
              },
            });
          }, 1500);
          return;
        }

        // Check if recipient or caller is already in a call
        if (userActiveCall.has(targetUserId)) {
          return socket.emit('call:failed', {
            reason: 'busy',
            message: 'Le correspondant est déjà en communication.',
          });
        }

        if (userActiveCall.has(user.id)) {
          return socket.emit('call:failed', {
            reason: 'busy',
            message: 'Vous êtes déjà dans un appel en cours.',
          });
        }

        // Persist call session in DB
        const callType = (type || 'audio').toLowerCase() === 'video' ? 'VIDEO' : 'AUDIO';
        const callSession = await ConversationsService.createCallSession(
          conversationId,
          user.id,
          targetUserId,
          callType
        );

        const callId = callSession.id;

        // Track active call
        activeCalls.set(callId, {
          callId,
          conversationId,
          callerId: user.id,
          receiverId: targetUserId,
          type: (type || 'audio').toLowerCase() === 'video' ? 'video' : 'audio',
          status: 'RINGING',
          startedAt: new Date(),
        });

        userActiveCall.set(user.id, callId);
        userActiveCall.set(targetUserId, callId);

        // Put caller into the call's socket room
        socket.join(`call:${callId}`);

        // Set 45s ringing timeout
        const timeoutTimer = setTimeout(async () => {
          const currentCall = activeCalls.get(callId);
          if (currentCall && currentCall.status === 'RINGING') {
            activeCalls.delete(callId);
            userActiveCall.delete(currentCall.callerId);
            userActiveCall.delete(currentCall.receiverId);
            callTimeoutTimers.delete(callId);

            await ConversationsService.endCallSession(callId, 'MISSED', 0);

            io.to(`user:${currentCall.callerId}`).emit('call:failed', {
              reason: 'timeout',
              message: 'Le correspondant ne répond pas.',
            });
            io.to(`user:${currentCall.receiverId}`).emit('call:ended', {
              callId,
              reason: 'timeout',
            });
          }
        }, 45000);
        callTimeoutTimers.set(callId, timeoutTimer);

        // Notify recipient with incoming call ringing event
        io.to(`user:${targetUserId}`).emit('call:incoming', {
          callId,
          conversationId,
          caller: {
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            avatarUrl: user.avatarUrl,
            country: user.country,
          },
          type: (type || 'audio').toLowerCase() === 'video' ? 'video' : 'audio',
        });

        // Notify caller that call is ringing
        socket.emit('call:ringing', { callId });
      } catch (err: any) {
        console.error('Error starting call:', err);
        socket.emit('call:failed', { message: 'Impossible d\'initier l\'appel.' });
      }
    });

    // B. Accept Call: Recipient answers
    socket.on('call:accept', async ({ callId }) => {
      const call = activeCalls.get(callId);
      if (!call || call.receiverId !== user.id) {
        return socket.emit('call:failed', { message: 'Appel introuvable ou expiré.' });
      }

      // Clear ringing timeout
      const ringTimer = callTimeoutTimers.get(callId);
      if (ringTimer) {
        clearTimeout(ringTimer);
        callTimeoutTimers.delete(callId);
      }

      call.status = 'CONNECTED';
      socket.join(`call:${callId}`);

      // Notify caller that call was accepted
      io.to(`user:${call.callerId}`).emit('call:accepted', {
        callId,
        receiver: {
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
        },
      });

      // Confirm connection to recipient
      socket.emit('call:connected', { callId });
    });

    // C. Reject Call: Recipient declines or times out
    socket.on('call:reject', async ({ callId, reason }) => {
      const call = activeCalls.get(callId);
      if (!call) return;

      const ringTimer = callTimeoutTimers.get(callId);
      if (ringTimer) {
        clearTimeout(ringTimer);
        callTimeoutTimers.delete(callId);
      }

      activeCalls.delete(callId);
      userActiveCall.delete(call.callerId);
      userActiveCall.delete(call.receiverId);

      // Finalize in DB
      await ConversationsService.endCallSession(callId, 'REJECTED', 0);

      // Notify caller
      io.to(`user:${call.callerId}`).emit('call:rejected', {
        callId,
        reason: reason || 'declined',
      });
    });

    // D. WebRTC Signaling Relay (SDP offer, SDP answer, ICE candidate)
    socket.on('webrtc:signal', ({ callId, targetUserId, signal }) => {
      io.to(`user:${targetUserId}`).emit('webrtc:signal', {
        callId,
        senderId: user.id,
        signal,
      });
    });

    // E. End Call: Hangup from either participant
    socket.on('call:end', async ({ callId, durationSec }) => {
      const call = activeCalls.get(callId);
      if (!call) return;

      const ringTimer = callTimeoutTimers.get(callId);
      if (ringTimer) {
        clearTimeout(ringTimer);
        callTimeoutTimers.delete(callId);
      }

      activeCalls.delete(callId);
      userActiveCall.delete(call.callerId);
      userActiveCall.delete(call.receiverId);

      const dur = typeof durationSec === 'number' ? durationSec : 0;
      await ConversationsService.endCallSession(callId, dur > 0 ? 'COMPLETED' : 'MISSED', dur);

      // Notify both participants via room AND direct user channels (resilient if still ringing)
      io.to(`call:${callId}`).emit('call:ended', {
        callId,
        durationSec: dur,
      });
      io.to(`user:${call.callerId}`).emit('call:ended', {
        callId,
        durationSec: dur,
      });
      io.to(`user:${call.receiverId}`).emit('call:ended', {
        callId,
        durationSec: dur,
      });

      // Leave socket room
      io.in(`call:${callId}`).socketsLeave(`call:${callId}`);
    });

    // =========================================================================
    // 4. DISCONNECT HANDLER
    // =========================================================================
    socket.on('disconnect', async () => {
      console.log(`❌ Client disconnected: ${user.displayName} (${socket.id})`);

      // Clean up all salons this socket had joined
      const joinedSalons = socketSalons.get(socket.id);
      if (joinedSalons && joinedSalons.size > 0) {
        for (const salonId of joinedSalons) {
          const salonMap = salonParticipants.get(salonId);
          if (salonMap) {
            salonMap.delete(user.id);
            if (salonMap.size === 0) {
              salonParticipants.delete(salonId);
            }
          }
          io.to(`salon:${salonId}`).emit('salon:user_left', {
            salonId,
            userId: user.id,
            displayName: user.displayName,
            timestamp: new Date(),
          });
        }
        socketSalons.delete(socket.id);
      }

      // Clean up active call if any
      const callId = userActiveCall.get(user.id);
      if (callId) {
        const ringTimer = callTimeoutTimers.get(callId);
        if (ringTimer) {
          clearTimeout(ringTimer);
          callTimeoutTimers.delete(callId);
        }

        const call = activeCalls.get(callId);
        if (call) {
          activeCalls.delete(callId);
          userActiveCall.delete(call.callerId);
          userActiveCall.delete(call.receiverId);

          const otherUserId = call.callerId === user.id ? call.receiverId : call.callerId;
          io.to(`user:${otherUserId}`).emit('call:ended', {
            callId,
            reason: 'disconnected',
          });

          await ConversationsService.endCallSession(callId, 'MISSED', 0);
        }
      }

      // Check if user still has other connections in user:${user.id}
      const userRoom = io.sockets.adapter.rooms.get(`user:${user.id}`);
      if (!userRoom || userRoom.size === 0) {
        onlineUserIds.delete(user.id);
        io.emit('presence:update', {
          userId: user.id,
          status: 'offline',
        });
        if (user.id && !user.id.startsWith('guest-')) {
          await prisma.user.update({
            where: { id: user.id },
            data: { status: 'OFFLINE' },
          }).catch(() => {});
        }
      }
    });
  });

  return io;
}
