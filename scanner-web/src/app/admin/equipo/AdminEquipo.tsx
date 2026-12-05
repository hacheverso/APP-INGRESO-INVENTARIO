'use client';
import { useEffect, useState } from 'react';
import type { StaffUnit } from '@/lib/staff-input';

type Staff = { id: string; name: string; enabled: boolean };
type Receipt = { id: string; reference: string; provider: string; records: StaffUnit[]; status: string; staff: { name: string }; historyId?: string };
type Panel = { staff: Staff[]; pending: Receipt[]; recent: Receipt[] };
const field = 'w-full rounded-lg border border-slate-500 bg-slate-900 p-3 text-white';
const button = 'min-h-11 rounded-lg bg-sky-300 px-3 py-2 font-bold text-slate-950 disabled:opacity-50';
async function api(action: string, body?: object): Promise<Panel & { pin?: string; staff: Staff | Staff[] }> {
    const res = await fetch('/api/admin/equipo/' + action, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) throw Error(data.error || 'No se pudo completar.');
    return data;
}
export default function AdminEquipo() {
    const [panel, setPanel] = useState<Panel>({ staff: [], pending: [], recent: [] });
    const [name, setName] = useState('');
    const [issued, setIssued] = useState<{ name: string; pin: string } | null>(null);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [selected, setSelected] = useState<Receipt | null>(null);
    const [trm, setTrm] = useState('');
    const [costs, setCosts] = useState<Record<string, string>>({});
    useEffect(() => { void api('panel').then(setPanel).catch(e => setError(e.message)); }, []);
    async function run(work: () => Promise<void>) {
        if (busy) return;
        setBusy(true); setError(''); setMessage('');
        try { await work(); setPanel(await api('panel')); }
        catch (e) { setError(e instanceof Error ? e.message : 'No se pudo completar'); }
        finally { setBusy(false); }
    }
    return <main className="mx-auto min-h-dvh max-w-3xl space-y-6 bg-slate-950 p-5 text-white">
        <a href="/" className="text-sky-300">Volver a Ingresados</a>
        <header><p className="text-sky-300">ADMINISTRACIÓN</p><h1 className="text-3xl font-bold">Equipo y recepciones</h1></header>
        {error && <p role="alert" className="rounded-lg bg-red-950 p-3 text-red-100">{error}</p>}
        {message && <p role="status" className="rounded-lg bg-emerald-950 p-3 text-emerald-100">{message}</p>}
        <section className="space-y-4 rounded-2xl border border-slate-600 p-4">
            <h2 className="text-xl font-bold">Crear PIN personal</h2>
            <p>El equipo usa el mismo enlace y cada persona tiene su propio PIN. Solo tú ves el PIN al crearlo o renovarlo.</p>
            <div className="flex flex-wrap gap-3">
                <a href="/equipo" className="text-sky-300 underline">Abrir acceso del equipo</a>
                <button type="button" className="text-sky-300 underline" onClick={() => { void navigator.clipboard.writeText(new URL('/equipo', location.origin).href).then(() => setMessage('Enlace copiado.')).catch(() => setError('Abre el enlace y cópialo de la barra del navegador.')); }}>Copiar enlace</button>
            </div>
            <form className="space-y-3" onSubmit={e => { e.preventDefault(); void run(async () => {
                const data = await api('crear', { name }); if (data.pin) setIssued({ name, pin: data.pin }); setName('');
            }); }}>
                <label className="block">Nombre del colaborador<input className={field} maxLength={80} required value={name} onChange={e => setName(e.target.value)} /></label>
                <button className={button} disabled={busy}>Crear PIN</button>
            </form>
            {issued && <div className="space-y-2 rounded-lg border border-sky-400 p-3">
                <p>PIN de {issued.name}. Compártelo en privado.</p>
                <output className="block font-mono text-2xl tracking-wide">{issued.pin}</output>
                <button type="button" className="text-sky-300" onClick={() => setIssued(null)}>Ocultar PIN</button>
            </div>}
            <ul className="space-y-2">
                {panel.staff.map(member => <li key={member.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-900 p-3">
                    <span>{member.name} · {member.enabled ? 'Activo' : 'Revocado'}</span>
                    <div className="flex flex-wrap gap-4">
                        <button disabled={busy} type="button" className="text-sky-300" onClick={() => {
                            if (!confirm('Renovar el PIN cierra las sesiones actuales de ' + member.name + '. ¿Continuar?')) return;
                            void run(async () => { const result = await api('renovar', { id: member.id }); if (result.pin) setIssued({ name: member.name, pin: result.pin }); });
                        }}>Renovar PIN</button>
                        {member.enabled && <button disabled={busy} type="button" className="text-red-200" onClick={() => {
                            if (!confirm('¿Revocar el acceso de ' + member.name + '?')) return;
                            void run(async () => { await api('revocar', { id: member.id }); setIssued(null); });
                        }}>Revocar acceso</button>}
                    </div>
                </li>)}
            </ul>
        </section>
        <section className="space-y-4 rounded-2xl border border-slate-600 p-4">
            <h2 className="text-xl font-bold">Lotes por revisar</h2>
            {!panel.pending.length && <p>No hay lotes pendientes.</p>}
            {panel.pending.map(receipt => <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-900 p-3" key={receipt.id}>
                <p><strong>{receipt.reference}</strong><br />{receipt.provider} · {receipt.staff.name} · {receipt.records.length} unidades</p>
                <button type="button" className="text-sky-300" disabled={busy} onClick={() => { setSelected(receipt); setTrm(''); setCosts({}); }}>Revisar lote</button>
            </div>)}
            {selected && <form className="space-y-3 rounded-lg border border-sky-400 p-3" onSubmit={e => { e.preventDefault(); void run(async () => {
                await api('aprobar', { id: selected.id, trm: Number(trm), costs: Object.fromEntries(Object.entries(costs).map(([upc, cost]) => [upc, Number(cost)])) });
                setSelected(null); setMessage('Lote guardado en Historial de Ingresados. No se envió a Holded.');
            }); }}>
                <h3 className="font-bold">Revisar {selected.reference}</h3>
                <ul className="max-h-52 overflow-y-auto">{selected.records.map(row => <li className="break-all" key={row.serial}>{row.upc} · {row.serial}</li>)}</ul>
                <label className="block">TRM (COP por dólar)<input className={field} type="number" min="500" max="20000" step="0.01" required value={trm} onChange={e => setTrm(e.target.value)} /></label>
                {Array.from(new Set(selected.records.map(u => u.upc))).map(code => <label className="block" key={code}>Costo unitario en USD · {code}
                    <input className={field} type="number" min="0.01" max="1000000" step="0.01" required value={costs[code] ?? ''} onChange={e => setCosts({ ...costs, [code]: e.target.value })} />
                </label>)}
                <div className="flex flex-wrap gap-3">
                    <button className={button} disabled={busy}>Guardar en historial</button>
                    <button type="button" disabled={busy} className="text-red-200" onClick={() => {
                        if (!confirm('¿Rechazar este lote? Se conserva la trazabilidad pero no se agrega al historial.')) return;
                        void run(async () => { await api('rechazar', { id: selected.id }); setSelected(null); setMessage('Lote rechazado sin cambiar el inventario.'); });
                    }}>Rechazar</button>
                    <button type="button" className="text-sky-300" onClick={() => setSelected(null)}>Cerrar revisión</button>
                </div>
            </form>}
            {panel.recent.length > 0 && <details><summary className="text-sky-300">Revisados recientemente</summary>
                <ul>{panel.recent.map(receipt => <li key={receipt.id}>{receipt.reference} · {receipt.staff.name} · {receipt.status === 'APPROVED' ? 'Guardado en historial' : 'Rechazado'}</li>)}</ul>
            </details>}
        </section>
    </main>;
}
