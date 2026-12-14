import { useCallback, useEffect, useRef, useState } from 'react';
import type { PurchaseStatus } from '@/lib/purchase-status';

export const purchaseUrl = '/api/holded/purchase-invoice';
type Row = PurchaseStatus & { id: string };

async function fetchStates(id?: string): Promise<Row[]> {
    const url = id ? purchaseUrl + '?sessionId=' + encodeURIComponent(id) : purchaseUrl;
    const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(7000) });
    if (!res.ok) throw new Error('No se pudo consultar la factura');
    const result = await res.json();
    if (!result.success || !Array.isArray(result.data)) throw new Error('Respuesta inválida');
    return result.data;
}

export async function checkPurchase(id: string) {
    const [row] = await fetchStates(id);
    if (!row || row.id !== id || !row.holdedInvoiceState) throw new Error('Ingreso no disponible');
    return row;
}

export function usePurchaseStatus(active: boolean) {
    const [states, setStates] = useState<Map<string, Row> | null>(null);
    const [offline, setOffline] = useState(false);
    const generation = useRef(0);

    const refresh = useCallback(async () => {
        const request = ++generation.current;
        try {
            const rows = await fetchStates();
            if (request !== generation.current) return;
            // Evita recalcular estadísticas y reescribir el historial local en
            // cada consulta cuando las facturas siguen iguales.
            setStates(prev => {
                if (prev?.size === rows.length && rows.every(row => {
                    const before = prev.get(row.id);
                    return before?.holdedInvoiceState === row.holdedInvoiceState &&
                        before.holdedInvoiceId === row.holdedInvoiceId &&
                        before.holdedInvoiceNum === row.holdedInvoiceNum;
                })) return prev;
                return new Map(rows.map(row => [row.id, row]));
            });
            setOffline(false);
        } catch {
            if (request === generation.current) setOffline(true);
        }
    }, []);

    useEffect(() => {
        if (!active) return;
        const sync = () => {
            if (document.visibilityState === 'visible') void refresh();
        };
        const disconnect = () => {
            generation.current++;
            setOffline(true);
        };
        sync();
        const timer = window.setInterval(sync, 8000);
        window.addEventListener('focus', sync);
        window.addEventListener('online', sync);
        window.addEventListener('offline', disconnect);
        document.addEventListener('visibilitychange', sync);
        return () => {
            generation.current++;
            window.clearInterval(timer);
            window.removeEventListener('focus', sync);
            window.removeEventListener('online', sync);
            window.removeEventListener('offline', disconnect);
            document.removeEventListener('visibilitychange', sync);
        };
    }, [active, refresh]);

    return { states, offline, refresh };
}
