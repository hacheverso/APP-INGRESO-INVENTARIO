// El marcador privado vive en la misma fila que protege, sin depender de la
// memoria de una instancia de Vercel. Nunca se devuelve como ID de Holded.
const PREFIX = 'ingresados:purchase:';
const REVIEW_AFTER_MS = 5 * 60_000;

export function purchaseToken() {
    return PREFIX + Date.now() + ':' + crypto.randomUUID();
}

export function needsReview(token: string) {
    return PREFIX + 'review:' + token.slice(PREFIX.length);
}

export type PurchaseStatus = {
    holdedInvoiceState: 'available' | 'processing' | 'review' | 'created';
    holdedInvoiceId: string | null;
    holdedInvoiceNum: string | null;
};

type InvoiceFields = { holdedInvoiceId: string | null; holdedInvoiceNum: string | null };

export function purchaseStatus(row: InvoiceFields): PurchaseStatus {
    const { holdedInvoiceId: id, holdedInvoiceNum: num } = row;
    if (id?.startsWith(PREFIX)) {
        const started = Number(id.slice(PREFIX.length).split(':')[0]);
        // El tiempo solo cambia el mensaje. Una reserva no caduca automáticamente.
        const active = Number.isFinite(started) && Date.now() - started < REVIEW_AFTER_MS;
        return {
            holdedInvoiceState: active ? 'processing' : 'review',
            holdedInvoiceId: null,
            holdedInvoiceNum: num
        };
    }
    // Hay ingresos antiguos con un solo dato de la factura. También se protegen.
    return {
        holdedInvoiceState: id !== null || num !== null ? 'created' : 'available',
        holdedInvoiceId: id,
        holdedInvoiceNum: num
    };
}
