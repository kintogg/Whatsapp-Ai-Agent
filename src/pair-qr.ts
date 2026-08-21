import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchLatestWaWebVersion, makeWASocket, useMultiFileAuthState } from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';

const authDir = process.env.AUTH_DIR?.trim() || './auth';
const qrOutput = process.env.QR_OUTPUT?.trim() || './data/whatsapp-pairing.png';

await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
await fs.mkdir(path.dirname(qrOutput), { recursive: true });
const { version, isLatest } = await fetchLatestWaWebVersion();
process.stdout.write(`WhatsApp Web version: ${version.join('.')} (live=${isLatest})\n`);

let restarting = false;

async function connect(): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const socket = makeWASocket({
    auth: state,
    version,
    logger: pino({ level: 'silent' }),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  socket.ev.on('creds.update', saveCreds);
  socket.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
    if (qr) {
      await QRCode.toFile(qrOutput, qr, { width: 480, margin: 2 });
      process.stdout.write(`QR ready: ${qrOutput}\n`);
    }
    if (connection === 'open') {
      restarting = false;
      process.stdout.write('Paired successfully.\n');
    } else if (connection === 'close') {
      const error = lastDisconnect?.error as { message?: string; output?: { statusCode?: number } } | undefined;
      const statusCode = error?.output?.statusCode;
      process.stdout.write(`Connection closed: ${JSON.stringify({ statusCode, message: error?.message })}\n`);
      if ((statusCode === 515 || statusCode === 408) && !restarting) {
        restarting = true;
        process.stdout.write('Reloading saved credentials and restarting the socket...\n');
        setTimeout(() => void connect(), 2_000);
      }
    }
  });
}

await connect();
