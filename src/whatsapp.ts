import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  makeWASocket,
  useMultiFileAuthState,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { config } from './config.js';
import type { BotDatabase } from './database.js';
import { saveImageStream } from './images.js';
import type { BotService } from './service.js';
import { completionText, progressText, type TaskProgress } from './progress.js';
import { markdownToWhatsApp, referencesRecentImage, researchPdfRequest, splitWhatsAppText } from './text.js';

const logger = pino({ level: 'silent' });

function mimeType(filename: string): string {
  const extension = path.extname(filename).toLowerCase();
  return ({
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
    '.csv': 'text/csv', '.zip': 'application/zip', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  } as Record<string, string>)[extension] ?? 'application/octet-stream';
}

function messageText(message: WAMessage): string {
  const content = message.message;
  return (content?.conversation ?? content?.extendedTextMessage?.text ?? content?.imageMessage?.caption ?? '').trim();
}

function imageContext(message: WAMessage): { direct: boolean; quotedId: string | null } {
  const direct = Boolean(message.message?.imageMessage);
  const contextInfo = message.message?.extendedTextMessage?.contextInfo ?? message.message?.imageMessage?.contextInfo;
  const quotedId = contextInfo?.quotedMessage?.imageMessage ? contextInfo.stanzaId ?? null : null;
  return { direct, quotedId };
}

function startTyping(socket: WASocket, jid: string): () => Promise<void> {
  let stopped = false;
  const pulse = async (): Promise<void> => {
    if (!stopped) await socket.sendPresenceUpdate('composing', jid).catch(() => undefined);
  };
  void pulse();
  const timer = setInterval(() => void pulse(), 8_000);
  timer.unref();
  return async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    await socket.sendPresenceUpdate('paused', jid).catch(() => undefined);
  };
}

function liveProgress(socket: WASocket, jid: string, quoted: WAMessage): TaskProgress {
  const startedAt = Date.now();
  let stage = 'Queued';
  let detail: string | undefined;
  let key: WAMessageKey | undefined;
  let stopped = false;
  let updates = Promise.resolve();

  const publish = (text: string): Promise<void> => {
    updates = updates.then(async () => {
      if (stopped && !key) return;
      if (!key) {
        const sent = await socket.sendMessage(jid, { text }, { quoted });
        key = sent?.key;
      } else {
        await socket.sendMessage(jid, { text, edit: key });
      }
    }).catch(() => undefined);
    return updates;
  };
  const initialTimer = setTimeout(() => void publish(progressText(stage, startedAt, Date.now(), detail)), 1_500);
  initialTimer.unref();
  const ticker = setInterval(() => {
    if (key && !stopped) void publish(progressText(stage, startedAt, Date.now(), detail));
  }, 10_000);
  ticker.unref();

  const finish = async (success: boolean, showResult: boolean): Promise<void> => {
    if (stopped) return;
    stopped = true;
    clearTimeout(initialTimer);
    clearInterval(ticker);
    if (key && showResult) await publish(completionText(success, startedAt));
    await updates;
  };
  return {
    async update(nextStage: string, nextDetail?: string): Promise<void> {
      stage = nextStage;
      detail = nextDetail;
      if (key && !stopped) await publish(progressText(stage, startedAt, Date.now(), detail));
    },
    complete: () => finish(true, true),
    fail: () => finish(false, true),
    cancel: () => finish(false, false),
  };
}

export interface WhatsAppController {
  sendText(jid: string, text: string): Promise<void>;
  stop(): void;
}

export async function startWhatsApp(db: BotDatabase, service: BotService): Promise<WhatsAppController> {
  await fs.mkdir(config.authDir, { recursive: true, mode: 0o700 });
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const { version } = await fetchLatestWaWebVersion();
  let stopped = false;
  let socket: WASocket;

  const connect = (): void => {
    socket = makeWASocket({ auth: state, version, logger, markOnlineOnConnect: false, syncFullHistory: false });
    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('connection.update', ({ connection, lastDisconnect }) => {
      if (connection === 'close' && !stopped) {
        const error = lastDisconnect?.error as { output?: { statusCode?: number } } | undefined;
        if (error?.output?.statusCode !== DisconnectReason.loggedOut) {
          setTimeout(connect, 3_000);
        }
      }
    });
    socket.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') {
        return;
      }
      for (const message of messages) {
        void handleMessage(socket, db, service, message);
      }
    });
  };
  connect();
  return {
    async sendText(jid: string, text: string): Promise<void> {
      for (const chunk of splitWhatsAppText(markdownToWhatsApp(text))) {
        await socket.sendMessage(jid, { text: chunk });
      }
    },
    stop(): void {
      stopped = true;
      socket?.end(undefined);
    },
  };
}

async function handleMessage(socket: WASocket, db: BotDatabase, service: BotService, message: WAMessage): Promise<void> {
  const replyJid = message.key.remoteJid;
  const alternateJid = message.key.remoteJidAlt;
  const isAllowed = (candidate: string): boolean => {
    if (candidate === config.adminJid) return true;
    return db.accessOverride(candidate) ?? config.allowedJids.has(candidate);
  };
  const jid = replyJid && isAllowed(replyJid) ? replyJid : alternateJid && isAllowed(alternateJid) ? alternateJid : null;
  if (!replyJid || !jid || message.key.fromMe || replyJid.endsWith('@g.us') || replyJid === 'status@broadcast') {
    return;
  }
  if (!message.key.id || !db.claimWhatsAppMessage(message.key.id)) {
    return;
  }
  db.ensureUser(jid);
  const text = messageText(message);
  const send = async (answer: string): Promise<void> => {
    for (const chunk of splitWhatsAppText(markdownToWhatsApp(answer))) {
      await socket.sendMessage(replyJid, { text: chunk }, { quoted: message });
    }
  };
  const sendFile = async (filePath: string, filename: string, caption: string): Promise<void> => {
    const mediaType = mimeType(filename);
    if (mediaType === 'image/png' || mediaType === 'image/jpeg' || mediaType === 'image/webp') {
      await socket.sendMessage(replyJid, { image: { url: filePath }, caption }, { quoted: message });
      return;
    }
    await socket.sendMessage(replyJid, {
      document: { url: filePath }, mimetype: mediaType, fileName: filename, caption,
    }, { quoted: message });
  };
  const researchRequest = researchPdfRequest(text);
  if (researchRequest !== null) {
    if (!researchRequest) {
      await send('Usage: /researchpdf <topic>');
      return;
    }
    const stopTyping = startTyping(socket, replyJid);
    const progress = liveProgress(socket, replyJid, message);
    const accepted = service.enqueueResearchPdf(jid, researchRequest, send, sendFile, stopTyping, progress);
    if (!accepted) {
      await progress.cancel();
      await stopTyping();
      await send('The request queue is full. Please try again in a moment.');
    }
    return;
  }
  if (text.startsWith('/')) {
    const response = await service.command(jid, text);
    await send(response ?? 'Unknown command. Send /help.');
    return;
  }

  const context = imageContext(message);
  let imagePath: string | null = null;
  if (context.direct) {
    try {
      const stream = await downloadMediaMessage(message, 'stream', {}, { logger, reuploadRequest: socket.updateMediaMessage });
      imagePath = await saveImageStream(stream, config.imageDir, config.maxImageBytes);
      if (message.key.id) {
        db.rememberImage(message.key.id, imagePath, 'image/jpeg');
      }
    } catch {
      await send('I could not process that image. Use JPEG, PNG, or WebP under 10MB.');
      return;
    }
    if (!text) {
      db.setPendingImage(jid, imagePath);
      await send('Image received. What would you like to know about it?');
      return;
    }
  } else if (context.quotedId) {
    imagePath = db.imageForMessage(context.quotedId)?.path ?? null;
  } else {
    imagePath = db.takePendingImage(jid);
    if (!imagePath && referencesRecentImage(text)) {
      const conversation = db.activeConversation(jid);
      const latestImage = conversation ? db.latestImage(conversation.id) : null;
      if (latestImage) {
        try {
          await fs.access(latestImage);
          imagePath = latestImage;
        } catch {
          imagePath = null;
        }
      }
    }
  }
  if (!text) {
    return;
  }
  const stopTyping = startTyping(socket, replyJid);
  const progress = liveProgress(socket, replyJid, message);
  const accepted = service.enqueueQuestion(jid, text, imagePath, send, sendFile, stopTyping, progress);
  if (!accepted) {
    await progress.cancel();
    await stopTyping();
    await send('The request queue is full. Please try again in a moment.');
  }
}
