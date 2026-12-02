/*
 * TEMPORARY TEST HELPER. Not part of the backend code, do not commit it, TEST DATABASE ONLY.
 * Jab aap /login par Continue dabate hain, ye script naya random code bana kar
 * DB mein daalta hai aur is terminal mein print karta hai (email ki zarurat nahi).
 *
 * Usage (backend folder se, doosre terminal mein, chalta rehne dein):
 *   npx tsx tmp-fixed-login-code.ts your-real@email.com [other@email.com ...]
 */
import dotenv from 'dotenv';
import { createHmac, randomInt } from 'node:crypto';
import { PrismaClient, Prisma } from '@prisma/client';

// Same env loading order as src/config/env.ts
const appEnv = process.env.APP_ENV ?? process.env.NODE_ENV ?? 'development';
dotenv.config({ path: `.env.${appEnv}` });
dotenv.config();

const secret = process.env.JWT_REFRESH_SECRET;
if (!secret) throw new Error('JWT_REFRESH_SECRET not found. Run this from the backend folder.');

const emails = process.argv.slice(2).map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@'));
if (emails.length === 0) throw new Error('Usage: npx tsx tmp-fixed-login-code.ts <email> [<email> ...]');

const TTL_MS = 10 * 60 * 1000; // same as the backend CODE_TTL_MS
const hashCode = (email: string, code: string) =>
  createHmac('sha256', secret).update(`${email}:${code}`).digest('hex');

const prisma = new PrismaClient();
const handledIds = new Set<string>(); // codes jo hum already process kar chuke hain

async function tick() {
  for (const email of emails) {
    const latest = await prisma.loginCode.findFirst({ where: { email }, orderBy: { createdAt: 'desc' } });
    if (!latest || handledIds.has(String(latest.id))) continue;

    const live = !latest.usedAt && latest.expiresAt.getTime() > Date.now();
    handledIds.add(String(latest.id));
    if (!live) continue;

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const created = await prisma.loginCode.create({
      data: {
        email,
        codeHash: hashCode(email, code),
        meta: (latest.meta ?? { portal: 'TRADER' }) as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + TTL_MS),
      },
    });
    handledIds.add(String(created.id));
    console.log(`[${new Date().toLocaleTimeString()}] ${email}: LOGIN CODE = ${code} (valid 10 min)`);
  }
}

console.log(`Watching ${emails.join(', ')}. Continue dabayein, code yahan print hoga. Ctrl+C to stop.`);

let running = false;
setInterval(async () => {
  if (running) return;
  running = true;
  try {
    await tick();
  } catch (e) {
    console.error('DB unreachable, retrying:', (e as Error).message.split('\n').filter(Boolean).pop());
  } finally {
    running = false;
  }
}, 1000);

//