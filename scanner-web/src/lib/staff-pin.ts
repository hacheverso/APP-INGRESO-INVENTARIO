import 'server-only';
import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { isIP } from 'node:net';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getSession } from '@/lib/auth';

const ttl = 12 * 60 * 60;
const cookieName = 'ingresados_staff';
function staffOrigin() {
    try {
        const url = new URL(process.env.INGRESADOS_STAFF_ORIGIN ?? '');
        if (url.origin !== process.env.INGRESADOS_STAFF_ORIGIN) return '';
        if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) return url.origin;
    } catch { /* Missing or invalid origin leaves the feature disabled. */ }
    return '';
}
export function staffEnabled() {
    return process.env.INGRESADOS_STAFF_PIN === '1'
        && (process.env.INGRESADOS_PIN_PEPPER?.length ?? 0) >= 32
        && (process.env.JWT_SECRET?.length ?? 0) >= 32
        && Boolean(process.env.INGRESADOS_OWNER_ID?.trim()) && Boolean(staffOrigin());
}
export function pinDigest(domain: string, value: string) {
    return createHmac('sha256', process.env.INGRESADOS_PIN_PEPPER ?? '').update(domain).update('\0').update(value).digest('hex');
}
export function makePin() { return randomInt(0, 10_000_000_000).toString().padStart(10, '0'); }
export function makeSessionToken() { return randomBytes(32).toString('base64url'); }
export const expiry = () => new Date(Date.now() + ttl * 1000);
export function setStaffCookie(res: NextResponse, value: string) {
    res.cookies.set({ name: cookieName, value, httpOnly: true, secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict', maxAge: value ? ttl : 0, path: '/' });
}
export async function getStaffToken() { return (await cookies()).get(cookieName)?.value ?? ''; }

export async function ownerSession() {
    if (!staffEnabled()) return null;
    const session = await getSession();
    const ownerId = process.env.INGRESADOS_OWNER_ID!.trim();
    if (!session || session.userId !== ownerId) return null;
    return prisma.user.findUnique({ where: { id: ownerId }, select: { id: true } });
}
export async function staffSession() {
    if (!staffEnabled()) return null;
    const raw = await getStaffToken();
    if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
    return prisma.staffPinSession.findFirst({
        where: { digest: pinDigest('session', raw), expiresAt: { gt: new Date() },
            staff: { enabled: true, ownerId: process.env.INGRESADOS_OWNER_ID!.trim() } },
        select: { staff: { select: { id: true, name: true, ownerId: true } } },
    });
}
export async function limited(req: Request) {
    const forwarded = req.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim();
    const ip = forwarded && isIP(forwarded) ? forwarded : 'unknown';
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    const slot = Math.floor(now / windowMs);
    const until = new Date((slot + 1) * windowMs);
    const global = 'global:' + slot;
    const address = 'addr:' + slot + ':' + pinDigest('ip', ip);
    // Check first to avoid creating many database rows after the global limit.
    const ceiling = await prisma.staffPinLimit.findUnique({ where: { key: global } });
    if ((ceiling?.attempts ?? 0) >= 240) return true;
    const result = await prisma.staffPinLimit.upsert({
        where: { key: address }, create: { key: address, until }, update: { attempts: { increment: 1 } },
    });
    if (result.attempts > 12) return true;
    const all = await prisma.staffPinLimit.upsert({
        where: { key: global }, create: { key: global, until }, update: { attempts: { increment: 1 } },
    });
    if (all.attempts === 1) {
        await prisma.staffPinLimit.deleteMany({ where: { until: { lt: new Date(now) } } });
        await prisma.staffPinSession.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
    }
    return all.attempts > 240;
}
export function response(data: unknown, status = 200) {
    return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
export const fail = (error: string, status = 400) => response({ error }, status);
export function appropriateOrigin(req: Request) {
    const origin = req.headers.get('origin');
    return !!origin && origin === staffOrigin() && /^application\/json(?:;|$)/i.test(req.headers.get('content-type') ?? '');
}
export async function readBody(req: Request): Promise<Record<string, unknown>> {
    const text = await req.text();
    if (text.length > 65000) throw Error('Invalid payload');
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid payload');
    return value as Record<string, unknown>;
}
