import fs from 'node:fs/promises';
import { fetchLatestWaWebVersion, makeWASocket, useMultiFileAuthState } from '@whiskeysockets/baileys';
import pino from 'pino';

const authDir = process.env.AUTH_DIR?.trim() || '/var/lib/wa-ai-bot/auth';
const phone = process.env.PAIRING_PHONE?.replace(/\D/g, '');
if (!phone) {
  throw new Error('Set PAIRING_PHONE to the dedicated WhatsApp number including country code');
}

await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
const { state, saveCreds } = await useMultiFileAuthState(authDir);
const { version, isLatest } = await fetchLatestWaWebVersion();
process.stdout.write(`WhatsApp Web version: ${version.join('.')} (live=${isLatest})\n`);
const socket = makeWASocket({ auth: state, version, logger: pino({ level: 'silent' }), markOnlineOnConnect: false });
socket.ev.on('creds.update', saveCreds);
socket.ev.on('connection.update', ({ connection, lastDisconnect }) => {
  if (connection === 'open') {
    process.stdout.write('Paired successfully.\n');
  } else if (connection === 'close') {
    const error = lastDisconnect?.error as {
      message?: string;
      data?: unknown;
      output?: { statusCode?: number; payload?: unknown };
    } | undefined;
    process.stdout.write(`Connection closed: ${JSON.stringify({
      statusCode: error?.output?.statusCode,
      message: error?.message,
      data: error?.data,
      payload: error?.output?.payload,
    })}\n`);
  }
});
if (!state.creds.registered) {
  // Baileys can construct the socket before the underlying WhatsApp WebSocket
  // is ready. Sending the pairing IQ immediately intermittently fails with 428.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const code = await socket.requestPairingCode(phone);
  process.stdout.write(`Pairing code: ${code}\nOpen WhatsApp → Linked devices → Link a device → Link with phone number.\n`);
} else {
  process.stdout.write('This authentication directory is already paired.\n');
  socket.end(undefined);
}
