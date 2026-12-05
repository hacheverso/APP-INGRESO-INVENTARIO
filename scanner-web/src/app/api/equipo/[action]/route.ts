import { Prisma } from '@prisma/client';
import prisma from '@/lib/prisma';
import { appropriateOrigin, expiry, fail, getStaffToken, limited, makeSessionToken, pinDigest, readBody, response, setStaffCookie, staffEnabled, staffSession } from '@/lib/staff-pin';
import { cleanText, PIN_RULE, UPC_RULE, UUID_RULE, unitsOf } from '@/lib/staff-input';

type Context = { params: Promise<{ action: string }> };
export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params }: Context) {
    if (!staffEnabled()) return fail('No disponible', 404);
    const { action } = await params;
    try {
        const session = await staffSession();
        if (!session) return fail('Entra con tu PIN', 401);
        if (action === 'sesion') return response({ name: session.staff.name });
        if (action === 'producto') {
            const upc = cleanText(new URL(req.url).searchParams.get('upc'), 48).toUpperCase();
            if (!UPC_RULE.test(upc)) return fail('UPC no válido');
            const product = await prisma.product.findUnique({
                where: { upc_userId: { upc, userId: session.staff.ownerId } }, select: { name: true, sku: true },
            });
            return response({ product });
        }
        return fail('No disponible', 404);
    } catch { return fail('No pudimos comprobar el acceso', 503); }
}

export async function POST(req: Request, { params }: Context) {
    if (!staffEnabled()) return fail('No disponible', 404);
    if (!appropriateOrigin(req)) return fail('Solicitud no permitida', 403);
    const { action } = await params;
    let body;
    try { body = await readBody(req); } catch { return fail('Datos no válidos'); }
    try {
        if (action === 'entrar') {
            if (await limited(req)) return fail('Demasiados intentos. Espera unos minutos.', 429);
            if (typeof body.pin !== 'string' || !PIN_RULE.test(body.pin)) return fail('PIN incorrecto o desactivado', 401);
            const digest = pinDigest('pin', body.pin);
            const token = makeSessionToken();
            const staff = await prisma.$transaction(async tx => {
                const rows = await tx.$queryRaw<{ id: string; name: string }[]>`
                    SELECT "id", "name" FROM "StaffPin"
                    WHERE "pinDigest" = ${digest} AND "enabled" = true
                      AND "ownerId" = ${process.env.INGRESADOS_OWNER_ID!.trim()}
                    FOR UPDATE
                `;
                const member = rows[0];
                if (!member) return null;
                const previous = await getStaffToken();
                if (/^[A-Za-z0-9_-]{43}$/.test(previous)) {
                    await tx.staffPinSession.deleteMany({ where: { digest: pinDigest('session', previous) } });
                }
                await tx.staffPinSession.create({ data: { digest: pinDigest('session', token), staffId: member.id, expiresAt: expiry() } });
                return member;
            });
            if (!staff) return fail('PIN incorrecto o desactivado', 401);
            const res = response({ name: staff.name });
            setStaffCookie(res, token);
            return res;
        }
        if (action === 'salir') {
            const raw = await getStaffToken();
            if (/^[A-Za-z0-9_-]{43}$/.test(raw)) await prisma.staffPinSession.deleteMany({ where: { digest: pinDigest('session', raw) } });
            const res = response({ ok: true });
            setStaffCookie(res, '');
            return res;
        }
        if (action !== 'lotes') return fail('No disponible', 404);
        const session = await staffSession();
        if (!session) return fail('Entra con tu PIN', 401);
        const id = typeof body.id === 'string' ? body.id : '';
        const provider = cleanText(body.provider, 80);
        const reference = cleanText(body.reference, 80);
        const records = unitsOf(body.records);
        if (!UUID_RULE.test(id) || !provider || !reference || !records) return fail('Completa proveedor, referencia y seriales sin repetir.');
        const result = await prisma.$transaction(async tx => {
            const locked = await tx.$queryRaw<{ id: string }[]>`
                SELECT "id" FROM "StaffPin" WHERE "id" = ${session.staff.id} AND "enabled" = true FOR UPDATE
            `;
            if (!locked.length) return 'unauthorized';
            const raw = await getStaffToken();
            const valid = await tx.staffPinSession.findFirst({ where: {
                digest: pinDigest('session', raw), staffId: session.staff.id, expiresAt: { gt: new Date() },
            } });
            if (!valid) return 'unauthorized';
            const prior = await tx.staffIntake.findUnique({ where: { id } });
            if (prior) return prior.staffId === session.staff.id && prior.provider === provider &&
                prior.reference === reference && JSON.stringify(unitsOf(prior.records)) === JSON.stringify(records)
                ? 'saved' : 'exists';
            if (await tx.staffIntake.count({ where: { staffId: session.staff.id, status: 'PENDING' } }) >= 30) return 'full';
            await tx.staffIntake.create({ data: { id, ownerId: session.staff.ownerId, staffId: session.staff.id, provider, reference, records } });
            return 'saved';
        });
        if (result === 'unauthorized') return fail('Entra con tu PIN', 401);
        if (result === 'full') return fail('Tienes 30 recepciones esperando revisión. Avísale a administración.', 429);
        if (result !== 'saved') return fail('Este envío ya existe', 409);
        return response({ id, received: records.length });
    } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return fail('Este envío ya existe', 409);
        return fail('No se pudo completar. No vuelvas a digitar las cajas si puedes reintentar el mismo envío.', 503);
    }
}
