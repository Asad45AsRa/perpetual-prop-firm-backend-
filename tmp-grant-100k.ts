/*
 * TEMPORARY TEST HELPER. Not part of the backend code, do not commit it, TEST DATABASE ONLY.
 * Keeps the login code of the given test emails at 000000 while it is running.
 *
 * How it works: the backend still creates its own random code when you press Continue on /login.
 * This script sees that new code within ~1 second and adds a 000000 code for the same email
 * (same HMAC the backend uses), so 000000 always works. Nothing in the backend is changed.
 *
 * Usage (from the backend folder, in a second terminal, keep it running):
 *   npx tsx tmp-fixed-login-code.ts your-real@email.com [other@email.com ...]
 */
import dotenv from 'dotenv';
import { createHmac } from 'node:crypto';
import { PrismaClient, Prisma } from '@prisma/client';

// Same env loading order as src/config/env.ts
const appEnv = process.env.APP_ENV ?? process.env.NODE_ENV ?? 'development';
dotenv.config({ path: `.env.${appEnv}` });
dotenv.config();

const secret = process.env.JWT_REFRESH_SECRET;
if (!secret) throw new Error('JWT_REFRESH_SECRET not found. Run this from the backend folder.');

const emails = process.argv.slice(2).map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@'));
if (emails.length === 0) throw new Error('Usage: npx tsx tmp-fixed-login-code.ts <email> [<email> ...]');

const FIXED = '000000';
const TTL_MS = 10 * 60 * 1000; // same as the backend CODE_TTL_MS
const hashCode = (email: string, code: string) => createHmac('sha256', secret).update(`${email}:${code}`).digest('hex');

const prisma = new PrismaClient();

async function tick() {
  for (const email of emails) {
    const latest = await prisma.loginCode.findFirst({ where: { email }, orderBy: { createdAt: 'desc' } });
    if (!latest) continue; // nobody pressed Continue yet
    const live = !latest.usedAt && latest.expiresAt.getTime() > Date.now();
    if (!live || latest.codeHash === hashCode(email, FIXED)) continue; // already used, expired, or already 000000
    await prisma.loginCode.create({
      data: {
        email,
        codeHash: hashCode(email, FIXED),
        meta: (latest.meta ?? { portal: 'TRADER' }) as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + TTL_MS),
      },
    });
    console.log(`[${new Date().toLocaleTimeString()}] ${email}: code 000000 is ready (valid 10 min)`);
  }
}

console.log(`Watching ${emails.join(', ')}. Press Continue on /login, then enter ${FIXED}. Ctrl+C to stop.`);
setInterval(() => tick().catch((e) => console.error(e)), 700);