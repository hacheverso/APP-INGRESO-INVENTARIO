import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import type { Prisma } from '@prisma/client';
import { needsReview, purchaseStatus, purchaseToken } from '@/lib/purchase-status';
import { getSession } from '@/lib/auth';
import {
    isHoldedConfigured,
    createHoldedProduct,
    findOrCreateSupplier,
    getHoldedProductsByBarcode,
    createPurchaseInvoice,
    HoldedInvoiceItem,
} from '@/lib/holded';

export const dynamic = 'force-dynamic';

// La numeración usa el día calendario de Colombia
const BOGOTA_TZ = 'America/Bogota';
const LOTE_PATTERN = /^\d{8}-\d{1,4}$/;

function getBogotaDayKey(): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: BOGOTA_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date()).replace(/-/g, ''); // "YYYYMMDD"
}

/**
 * Siguiente consecutivo del día calculado desde NUESTRAS sesiones (títulos de
 * lote y facturas ya emitidas), sin depender del listado de Holded.
 */
async function nextDocNumberFromDb(tx: Prisma.TransactionClient, userId: string, dayKey: string): Promise<string> {
    const sessions = await tx.historySession.findMany({
        where: { userId },
        select: { batchName: true, holdedInvoiceNum: true }
    });
    const pattern = new RegExp(`^${dayKey}-(\\d{1,4})$`);
    let maxSeq = 0;
    for (const s of sessions) {
        for (const candidate of [s.batchName, s.holdedInvoiceNum]) {
            const m = (candidate || '').trim().match(pattern);
            if (m) maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
        }
    }
    return `${dayKey}-${String(maxSeq + 1).padStart(3, '0')}`;
}

// Solo referencias de facturación. Esta lectura no descarga registros, imágenes,
// hojas de cálculo ni datos de Holded.
export async function GET(req: Request) {
    const auth = await getSession();
    if (!auth) return NextResponse.json({ success: false, error: 'No autenticado' }, { status: 401 });
    const id = new URL(req.url).searchParams.get('sessionId');
    const rows = await prisma.historySession.findMany({
        where: { userId: auth.userId, ...(id !== null ? { id } : {
            OR: [{ holdedInvoiceId: { not: null } }, { holdedInvoiceNum: { not: null } }]
        }) },
        select: { id: true, holdedInvoiceId: true, holdedInvoiceNum: true }
    });
    return NextResponse.json({
        success: true,
        data: rows.map(row => ({ id: row.id, ...purchaseStatus(row) }))
    }, { headers: { 'Cache-Control': 'private, no-store' } });
}

class InvalidPurchase extends Error {}

// Transacción corta. Los envíos a Holded empiezan solo después del COMMIT.
// El bloqueo del usuario serializa la elección del consecutivo entre lotes.
// El UPDATE condicional protege el ingreso y se coordina con la reedición.
async function reservePurchase(userId: string, id: string, token: string) {
    return prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
        const claim = await tx.historySession.updateMany({
            where: { id, userId, holdedInvoiceId: null, holdedInvoiceNum: null },
            data: { holdedInvoiceId: token }
        });
        if (!claim.count) {
            const row = await tx.historySession.findFirst({
                where: { id, userId },
                select: { holdedInvoiceId: true, holdedInvoiceNum: true }
            });
            return { blocked: row ? purchaseStatus(row) : null } as const;
        }

        const session = await tx.historySession.findFirstOrThrow({
            where: { id, userId, holdedInvoiceId: token },
            include: { records: true }
        });
        const providerName = session.provider?.trim();
        if (!providerName) throw new InvalidPurchase('Asigna un proveedor al ingreso antes de facturar.');
        if (!session.records.some(r => r.trm > 1)) {
            throw new InvalidPurchase('Solo se pueden facturar ingresos en COP con TRM.');
        }
        const lote = (session.batchName || '').trim();
        const docNumber = LOTE_PATTERN.test(lote)
            ? lote : await nextDocNumberFromDb(tx, userId, getBogotaDayKey());
        const duplicate = await tx.historySession.findFirst({
            where: { userId, holdedInvoiceNum: docNumber },
            select: { id: true }
        });
        if (duplicate) {
            throw new InvalidPurchase(`El número ${docNumber} ya está reservado o facturado en otro ingreso. Revisa el lote.`);
        }
        await tx.historySession.update({
            where: { id, userId, holdedInvoiceId: token },
            data: { holdedInvoiceNum: docNumber }
        });
        return { session, providerName, docNumber } as const;
    }, { isolationLevel: 'ReadCommitted' });
}

export async function POST(req: Request) {
    let reservation: { id: string; userId: string; holdedInvoiceId: string; holdedInvoiceNum: string } | undefined;
    let sent = false;
    try {
        const authSession = await getSession();
        if (!authSession) return NextResponse.json({ success: false, error: 'No autenticado' }, { status: 401 });

        const { sessionId } = await req.json();
        if (typeof sessionId !== 'string' || !sessionId.trim()) {
            return NextResponse.json({ success: false, error: 'sessionId es requerido' }, { status: 400 });
        }
        if (!isHoldedConfigured()) {
            return NextResponse.json({ success: false, error: 'Holded no está configurado.' }, { status: 500 });
        }

        const token = purchaseToken();
        const result = await reservePurchase(authSession.userId, sessionId, token);
        if ('blocked' in result) {
            const state = result.blocked;
            if (!state) return NextResponse.json({ success: false, error: 'Sesión no encontrada' }, { status: 404 });
            return NextResponse.json({
                success: false, ...state,
                alreadyInvoiced: state.holdedInvoiceState === 'created',
                invoiceNum: state.holdedInvoiceNum,
                error: state.holdedInvoiceState === 'processing' ? 'Otro equipo está creando la factura.'
                    : state.holdedInvoiceState === 'review' ? 'Verifica el resultado en Holded. El reenvío está bloqueado.'
                    : 'Este ingreso ya tiene una factura en Holded.'
            }, { status: 409 });
        }
        const { session, providerName, docNumber } = result;
        reservation = { id: sessionId, userId: authSession.userId, holdedInvoiceId: token, holdedInvoiceNum: docNumber };

        // Agrupar registros por UPC: cantidad total y costo total en COP
        const grouped = new Map<string, { upc: string; sku: string; nombre: string; imagen: string; units: number; totalCop: number }>();
        for (const r of session.records) {
            const key = r.upc;
            const entry = grouped.get(key) || { upc: r.upc, sku: r.sku, nombre: r.nombre, imagen: r.imagen, units: 0, totalCop: 0 };
            entry.units += r.cantidad;
            entry.totalCop += r.costoCop;
            if (!entry.nombre && r.nombre) entry.nombre = r.nombre;
            if (!entry.imagen && r.imagen) entry.imagen = r.imagen;
            grouped.set(key, entry);
        }

        // Nombre/SKU/imagen ACTUALES del catálogo (no los congelados en el ingreso),
        // para que un producto renombrado se facture con su nombre nuevo.
        const catalogProducts = await prisma.product.findMany({
            where: { userId: authSession.userId, upc: { in: Array.from(grouped.keys()) } },
            select: { upc: true, name: true, sku: true, image: true, holdedId: true }
        });
        const catalog = new Map(catalogProducts.map(p => [p.upc, p]));

        // 1. Resolver proveedor (buscar o crear)
        const supplier = await findOrCreateSupplier(providerName);

        // 2. Vincular productos de Holded por código de barras; crear los que falten.
        //    El listado completo de Holded solo se pide si alguna línea no tiene holdedId guardado.
        let barcodeMap: Map<string, string> | null = null;
        const getBarcodeMap = async () => barcodeMap ?? (barcodeMap = await getHoldedProductsByBarcode());
        let createdProducts = 0;
        const items: HoldedInvoiceItem[] = [];

        for (const line of grouped.values()) {
            const cat = catalog.get(line.upc);
            const nombre = (cat?.name || line.nombre || `Producto ${line.upc}`);
            const sku = (cat?.sku || line.sku || line.upc);
            const imagen = (cat?.image || line.imagen || '');

            // Preferir el id de Holded que la app guardó para ESTE producto (canónico);
            // así, aunque en Holded haya duplicados con el mismo código de barras, la
            // línea se vincula al producto correcto en vez de al primero que aparezca.
            let productId = cat?.holdedId || (await getBarcodeMap()).get(line.upc);
            if (!productId) {
                const created = await createHoldedProduct({
                    name: nombre,
                    barcode: line.upc,
                    sku: sku || null,
                    imageUrl: imagen || null
                });
                if (created.ok && created.holdedId) {
                    productId = created.holdedId;
                    createdProducts++;
                }
                // Si tampoco se pudo crear, la línea va sin vínculo (solo texto)
            }
            const unitPriceCop = line.units > 0 ? Math.round((line.totalCop / line.units) * 100) / 100 : 0;
            items.push({
                name: nombre,
                sku,
                units: line.units,
                unitPriceCop,
                productId
            });
        }

        // Desde aquí, incluso un timeout puede corresponder a una compra creada.
        const totalCop = items.reduce((acc, i) => acc + i.unitPriceCop * i.units, 0);
        sent = true;
        const holdedInvoiceId = await createPurchaseInvoice({
            contactId: supplier.id,
            docNumber,
            dateTs: Math.floor(Date.now() / 1000),
            notes: `Lote: ${session.batchName || session.id} — creada desde INGRESADOS`,
            items
        });

        await prisma.historySession.update({
            where: reservation,
            data: { holdedInvoiceId, holdedInvoiceNum: docNumber }
        });

        return NextResponse.json({
            success: true,
            holdedInvoiceState: 'created',
            holdedInvoiceNum: docNumber,
            holdedInvoiceId,
            invoiceNum: docNumber,
            supplierName: providerName,
            supplierCreated: supplier.created,
            lineCount: items.length,
            totalCop,
            createdProducts
        });
    } catch (error) {
        if (error instanceof InvalidPurchase) {
            return NextResponse.json({ success: false, error: error.message }, { status: 400 });
        }
        if (reservation) {
            // Nunca liberar otra reserva ni borrar una confirmación ya guardada.
            try {
                await prisma.historySession.updateMany({
                    where: reservation,
                    data: sent ? { holdedInvoiceId: needsReview(reservation.holdedInvoiceId) }
                        : { holdedInvoiceId: null, holdedInvoiceNum: null }
                });
            } catch (saveError) {
                console.error('No se pudo actualizar la reserva de compra', saveError);
            }
        }
        console.error('Error creando factura de compra en Holded:', error);
        return NextResponse.json({
            success: false,
            error: sent ? `Verifica la factura ${reservation?.holdedInvoiceNum} en Holded. El reenvío está bloqueado.`
                : 'No se pudo preparar la compra. Actualiza el historial para verificar su estado.'
        }, { status: 500 });
    }
}
