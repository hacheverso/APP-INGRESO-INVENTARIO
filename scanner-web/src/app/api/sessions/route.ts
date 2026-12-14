import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { purchaseStatus } from '@/lib/purchase-status';

class PurchaseInProgress extends Error {}
import { getSession } from '@/lib/auth';
import { fetchSheetsProducts } from '@/lib/sheets';

export const dynamic = 'force-dynamic';

export async function GET() {
    try {
        const session = await getSession();
        if (!session) return NextResponse.json({ success: false, error: 'No autenticado' }, { status: 401 });

        const sessions = await prisma.historySession.findMany({
            where: { userId: session.userId },
            include: {
                records: true
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        // Fetch sheets data for image enrichment
        let sheetsData: Record<string, any> = {};
        try {
            const sheets = await fetchSheetsProducts();
            if (sheets.success) sheetsData = sheets.data;
        } catch (_) { /* ignore sheets failures */ }

        const formattedSessions = sessions.map(s => {
            const sessionMoneda = s.records.some(r => r.trm > 1) ? 'COP' : 'USD';
            
            return {
                id: s.id,
                fecha: s.date,
                lote: s.batchName || "",
                proveedor: s.provider || "",
                totalRecords: s.records.length,
                totalUnidades: s.totalItems,
                costoTotalCOP: s.totalCop,
                monedaBase: sessionMoneda,
                ...purchaseStatus(s),
                records: s.records.map(r => {
                    const serialesArray = JSON.parse(r.seriales || '[]');
                    const isCOP = r.trm > 1;
                    // Image: use stored image, or fall back to sheets data
                    const storedImagen = r.imagen || '';
                    const sheetsImagen = sheetsData[r.upc]?.IMAGEN || '';
                    
                    // En registros nuevos, r.costoUsd tiene el valor en dólares puro.
                    // En registros corruptos viejos donde costoUsd guardó 0, lo derivamos dividiendo el costoCop / (trm * cantidad)
                    let costoUnitarioUsd = r.costoUsd;
                    if (costoUnitarioUsd === 0 && r.costoCop > 0 && r.trm > 0 && r.cantidad > 0 && isCOP) {
                        costoUnitarioUsd = r.costoCop / (r.trm * r.cantidad);
                    }

                    return {
                        ID: r.id,
                        FechaHora: r.fecha,
                        Lote: s.batchName || "",
                        Proveedor: s.provider || "",
                        Tipo: r.tipo || (serialesArray.length > 0 && serialesArray[0] ? 'SERIAL' : 'MASIVO'),
                        UPC: r.upc,
                        Nombre: r.nombre,
                        SKU: r.sku,
                        Serial: serialesArray.length > 0 ? serialesArray[0] : "",
                        Cantidad: r.cantidad,
                        Nota: "",
                        Moneda: isCOP ? 'COP' : 'USD',
                        CostoUnitario: costoUnitarioUsd,
                        TasaCambio: r.trm || 1,
                        CostoTotalCOP: r.costoCop,
                        Imagen: storedImagen || sheetsImagen
                    };
                })
            };
        });

        return NextResponse.json({ success: true, data: formattedSessions });
    } catch (error: any) {
        console.error("Error fetching sessions:", error);
        return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }
}

export async function POST(req: Request) {
    try {
        const authSession = await getSession();
        if (!authSession) return NextResponse.json({ success: false, error: 'No autenticado' }, { status: 401 });

        const body = await req.json();
        const { id, date, batchName, proveedor, totalItems, totalCop, records } = body;

        if (typeof id !== 'string' || !id.trim() || !Array.isArray(records)) {
            return NextResponse.json({ success: false, error: 'Invalid session payload' }, { status: 400 });
        }

        const newSession = await prisma.$transaction(async (tx) => {
            // Actualizar la misma fila conserva fecha, identidad y referencia de
            // Holded. Los campos de facturación nunca se toman del navegador.
            const owner = { id, userId: authSession.userId };
            const previa = await tx.historySession.findFirst({
                where: owner,
                select: { holdedInvoiceId: true, holdedInvoiceNum: true }
            });
            const values = { batchName: batchName || null, provider: proveedor || null, totalItems, totalCop };
            let session;
            if (previa) {
                const state = purchaseStatus(previa).holdedInvoiceState;
                if (state === 'processing' || state === 'review') throw new PurchaseInProgress();
                // Si otro equipo reservó la factura desde la lectura, abortar
                // antes de sustituir los registros que se están facturando.
                const saved = await tx.historySession.updateMany({
                    where: { ...owner, ...previa }, data: values
                });
                if (!saved.count) throw new PurchaseInProgress();
                session = await tx.historySession.findFirstOrThrow({ where: owner });
                await tx.historyRecord.deleteMany({ where: { sessionId: id } });
            } else {
                session = await tx.historySession.create({ data: { ...owner, date, ...values } });
            }

            // Insert all child records
            if (records.length > 0) {
                await tx.historyRecord.createMany({
                    data: records.map((r: any) => ({
                        id: crypto.randomUUID(),
                        sessionId: session.id,
                        fecha: r.FechaHora || new Date().toISOString(),
                        cantidad: r.Cantidad || 1,
                        seriales: JSON.stringify(r.Serial ? [r.Serial] : []),
                        tipo: r.Tipo || 'MASIVO',
                        upc: r.UPC,
                        sku: r.SKU || '',
                        nombre: r.Nombre || 'Producto Sin Nombre',
                        imagen: r.Imagen || '',
                        costoUsd: r.CostoUnitario || 0,
                        costoCop: r.CostoTotalCOP || 0,
                        trm: r.TasaCambio || 1
                    }))
                });
            }

            return { ...session, ...purchaseStatus(session) };
        });

        return NextResponse.json({ success: true, data: newSession });
    } catch (error: any) {
        if (error instanceof PurchaseInProgress) {
            return NextResponse.json({
                success: false, error: 'El estado de la factura cambió o requiere verificación. Revisa el historial antes de guardar.'
            }, { status: 409 });
        }
        console.error("Error creating session transaction:", error);
        return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }
}
