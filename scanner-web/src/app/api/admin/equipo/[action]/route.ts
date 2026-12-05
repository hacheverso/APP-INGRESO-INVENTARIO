import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import prisma from '@/lib/prisma';
import { appropriateOrigin, fail, makePin, ownerSession, pinDigest, readBody, response, staffEnabled } from '@/lib/staff-pin';
import { cleanText, unitsOf, UUID_RULE } from '@/lib/staff-input';

type Context = { params: Promise<{ action: string }> };
export const dynamic = 'force-dynamic';
const safeStaff = { id: true, name: true, enabled: true, createdAt: true } as const;
class ReviewError extends Error {}

export async function GET(_req: Request, { params }: Context) {
    if (!staffEnabled()) return fail('No disponible', 404);
    try {
        const owner = await ownerSession();
        if (!owner) return fail('Solo administración', 403);
        const { action } = await params;
        if (action !== 'panel') return fail('No disponible', 404);
        const [staff, pending, recent] = await Promise.all([
            prisma.staffPin.findMany({ where: { ownerId: owner.id }, select: safeStaff, orderBy: { name: 'asc' }, take: 100 }),
            prisma.staffIntake.findMany({ where: { ownerId: owner.id, status: 'PENDING' }, include: { staff: { select: { name: true } } }, orderBy: { createdAt: 'asc' }, take: 50 }),
            prisma.staffIntake.findMany({ where: { ownerId: owner.id, status: { not: 'PENDING' } }, select: { id: true, reference: true, status: true, historyId: true, reviewedAt: true, staff: { select: { name: true } } }, orderBy: { reviewedAt: 'desc' }, take: 20 }),
        ]);
        return response({ staff, pending, recent });
    } catch { return fail('No se pudo abrir el panel', 503); }
}

export async function POST(req: Request, { params }: Context) {
    if (!staffEnabled()) return fail('No disponible', 404);
    if (!appropriateOrigin(req)) return fail('Solicitud no permitida', 403);
    let body;
    try { body = await readBody(req); } catch { return fail('Datos no válidos'); }
    try {
        const owner = await ownerSession();
        if (!owner) return fail('Solo administración', 403);
        const { action } = await params;
        const id = cleanText(body.id, 80);
        if (action === 'crear') {
            const name = cleanText(body.name, 80);
            if (!name) return fail('Escribe el nombre de la persona.');
            if (await prisma.staffPin.count({ where: { ownerId: owner.id } }) >= 100) return fail('Límite de 100 perfiles alcanzado.', 409);
            const pin = makePin();
            const staff = await prisma.staffPin.create({ data: { ownerId: owner.id, name, pinDigest: pinDigest('pin', pin) }, select: safeStaff });
            return response({ staff, pin }, 201);
        }
        if (action === 'renovar' || action === 'revocar') {
            if (!id) return fail('Perfil no válido.');
            const pin = action === 'renovar' ? makePin() : null;
            const changed = await prisma.$transaction(async tx => {
                const result = await tx.staffPin.updateMany({ where: { id, ownerId: owner.id }, data: {
                    pinDigest: pin ? pinDigest('pin', pin) : null, enabled: !!pin,
                } });
                if (result.count) await tx.staffPinSession.deleteMany({ where: { staffId: id } });
                return result.count;
            });
            return changed ? response({ ok: true, pin }) : fail('Perfil no encontrado', 404);
        }
        if ((action !== 'aprobar' && action !== 'rechazar') || !UUID_RULE.test(id)) return fail('No disponible', 404);
        const trm = body.trm;
        const costs = body.costs as Record<string, unknown> | undefined;
        if (action === 'aprobar' && (typeof trm !== 'number' || !Number.isFinite(trm) || trm < 500 || trm > 20000 || !costs || typeof costs !== 'object' || Array.isArray(costs))) {
            return fail('Indica TRM y costo unitario en USD por UPC.');
        }
        const result = await prisma.$transaction(async tx => {
            // Claim the pending row atomically. A second click cannot create a second HistorySession.
            const claim = await tx.staffIntake.updateMany({ where: { id, ownerId: owner.id, status: 'PENDING' }, data: {
                status: action === 'rechazar' ? 'REJECTED' : 'APPROVED', reviewedAt: new Date(),
            } });
            if (!claim.count) return null;
            if (action === 'rechazar') return { ok: true };
            const lot = await tx.staffIntake.findUniqueOrThrow({ where: { id } });
            const units = unitsOf(lot.records);
            if (!units) throw new ReviewError('Este lote no contiene seriales válidos.');
            const upcs = Array.from(new Set(units.map(u => u.upc)));
            const catalog = await tx.product.findMany({ where: { userId: owner.id, upc: { in: upcs } }, select: { upc: true, sku: true, name: true, image: true } });
            const byUpc = new Map(catalog.map(p => [p.upc, p]));
            for (const upc of upcs) {
                if (!byUpc.has(upc)) throw new ReviewError('Falta el UPC ' + upc + ' en el catálogo de Ingresados.');
                const cost = costs![upc];
                if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0 || cost > 1000000) throw new ReviewError('Falta el costo en USD del UPC ' + upc + '.');
            }
            const existing = await tx.historyRecord.findFirst({ where: { session: { userId: owner.id },
                OR: units.map(u => ({ seriales: { contains: JSON.stringify(u.serial), mode: 'insensitive' } })) },
                select: { id: true } });
            if (existing) throw new ReviewError('Al menos un serial ya está en el historial. Revísalo antes de aprobar.');
            const timestamp = lot.createdAt.toISOString();
            const records = units.map(unit => {
                const product = byUpc.get(unit.upc)!;
                const cost = costs![unit.upc] as number;
                return { fecha: timestamp, cantidad: 1, seriales: JSON.stringify([unit.serial]), tipo: 'SERIAL',
                    upc: unit.upc, sku: product.sku, nombre: product.name, imagen: product.image ?? '', costoUsd: cost,
                    costoCop: Math.round(cost * (trm as number) * 100) / 100, trm: trm as number };
            });
            const historyId = randomUUID();
            await tx.historySession.create({ data: { id: historyId, userId: owner.id,
                date: lot.createdAt.toLocaleString('es-CO', { timeZone: 'America/Bogota' }),
                batchName: lot.reference, provider: lot.provider, totalItems: units.length,
                totalCop: records.reduce((sum, row) => sum + row.costoCop, 0),
                records: { create: records } } });
            await tx.staffIntake.update({ where: { id }, data: { historyId } });
            return { ok: true, historyId };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 });
        return result ? response(result) : fail('Ese lote ya fue revisado o no existe', 409);
    } catch (err) {
        if (err instanceof ReviewError) return fail(err.message, 409);
        if (err instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2034'].includes(err.code)) return fail('Hubo un cambio al mismo tiempo. Actualiza y reintenta.', 409);
        return fail('No se pudo completar la operación', 503);
    }
}
