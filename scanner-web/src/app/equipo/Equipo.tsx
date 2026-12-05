'use client';
import { useRef, useState } from 'react';
import { PIN_RULE, unitsOf, type StaffUnit } from '@/lib/staff-input';

const field = 'w-full rounded-xl border border-slate-500 bg-slate-900 p-3 text-base text-white';
const button = 'min-h-12 rounded-xl bg-sky-300 px-4 py-2 font-bold text-slate-950 disabled:opacity-50';
async function post(action: string, body: object) {
    const res = await fetch('/api/equipo/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw Error(data.error || 'No se pudo completar');
    return data;
}

export default function Equipo({ initialName }: { initialName: string }) {
    const [name, setName] = useState(initialName);
    const [pin, setPin] = useState('');
    const [provider, setProvider] = useState('');
    const [reference, setReference] = useState('');
    const [upc, setUpc] = useState('');
    const [serial, setSerial] = useState('');
    const [records, setRecords] = useState<StaffUnit[]>([]);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const serialField = useRef<HTMLInputElement>(null);
    const upcField = useRef<HTMLInputElement>(null);
    const sendId = useRef('');
    function dirty() { sendId.current = ''; }
    async function action(work: () => Promise<void>) {
        if (busy) return;
        setBusy(true); setMessage(''); setError('');
        try { await work(); }
        catch (e) { setError(e instanceof Error ? e.message : 'No se pudo completar'); }
        finally { setBusy(false); }
    }
    function add() {
        setError(''); setMessage('');
        const next = unitsOf([...records, { upc, serial }]);
        if (!next) { setError('Revisa el UPC y el serial. No se aceptan seriales repetidos ni más de 150 unidades por lote.'); return; }
        dirty(); setRecords(next); setUpc(''); setSerial(''); upcField.current?.focus();
    }
    return <main className="mx-auto min-h-dvh max-w-xl space-y-5 bg-slate-950 p-5 text-white">
        <header><p className="text-sky-300">INGRESADOS · EQUIPO</p><h1 className="text-3xl font-bold">{name ? 'Recibir mercancía' : 'Entrar con PIN'}</h1></header>
        {!name ? <form className="space-y-4" onSubmit={e => { e.preventDefault(); void action(async () => {
            if (!PIN_RULE.test(pin)) throw Error('Escribe los 10 números del PIN.');
            const result = await post('entrar', { pin }); setName(result.name); setPin('');
        }); }}>
            <label className="block">PIN personal<input className={field} type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{10}" maxLength={10} required value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ''))} /></label>
            <button className={button} disabled={busy}>Entrar</button>
            <p className="text-slate-300">Pídele tu PIN personal a administración. No necesitas correo.</p>
        </form> : <>
            <div className="flex justify-between gap-2"><p>Hola, {name}</p><button type="button" className="text-sky-300" onClick={() => {
                if (records.length && !confirm('¿Salir y perder el lote sin enviar?')) return;
                void action(async () => { await post('salir', {}); setName(''); setRecords([]); setProvider(''); setReference(''); setUpc(''); setSerial(''); dirty(); });
            }} disabled={busy}>Cerrar sesión</button></div>
            <p className="text-slate-300">Recibe y envía el lote. Queda pendiente hasta que administración revise seriales y costos.</p>
            <fieldset className="space-y-3" disabled={busy}>
                <label className="block">Proveedor<input className={field} maxLength={80} value={provider} onChange={e => { dirty(); setProvider(e.target.value); }} /></label>
                <label className="block">Referencia del lote o remisión<input className={field} maxLength={80} value={reference} onChange={e => { dirty(); setReference(e.target.value); }} /></label>
                <form className="space-y-3 rounded-2xl border border-slate-600 p-4" onSubmit={e => { e.preventDefault(); add(); }}>
                    <label className="block">UPC<input className={field} ref={upcField} maxLength={48} autoCapitalize="characters" spellCheck={false} required value={upc} onChange={e => setUpc(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); serialField.current?.focus(); } }} /></label>
                    <label className="block">Serial o IMEI<input className={field} ref={serialField} maxLength={48} autoCapitalize="characters" spellCheck={false} required value={serial} onChange={e => setSerial(e.target.value)} /></label>
                    <button className={button}>Agregar unidad</button>
                </form>
                <p className="font-bold">{records.length} {records.length === 1 ? 'unidad' : 'unidades'} en el lote</p>
                <ul className="max-h-64 space-y-2 overflow-y-auto">
                    {records.map(row => <li key={row.serial} className="flex justify-between gap-2 rounded-lg bg-slate-900 p-3">
                        <span className="break-all"><span className="block">{row.upc}</span><span className="text-slate-300">{row.serial}</span></span>
                        <button type="button" className="text-sky-300" aria-label={'Quitar ' + row.serial} onClick={() => { dirty(); setRecords(records.filter(x => x.serial !== row.serial)); }}>Quitar</button>
                    </li>)}
                </ul>
                <button className={button + ' w-full'} type="button" disabled={!records.length || !provider.trim() || !reference.trim()} onClick={() => void action(async () => {
                    if (upc.trim() || serial.trim()) throw Error('Agrega o borra la unidad que quedó a medio digitar antes de enviar.');
                    sendId.current ||= crypto.randomUUID();
                    const result = await post('lotes', { id: sendId.current, provider, reference, records });
                    setMessage('Lote recibido: ' + result.received + ' unidades. Quedó pendiente de revisión.');
                    setRecords([]); setProvider(''); setReference(''); dirty();
                })}>{busy ? 'Procesando…' : 'Enviar lote a revisión'}</button>
            </fieldset>
        </>}
        {error && <p role="alert" className="rounded-lg bg-red-950 p-3 text-red-100">{error}</p>}
        {message && <p role="status" className="rounded-lg bg-emerald-950 p-3 text-emerald-100">{message}</p>}
    </main>;
}
