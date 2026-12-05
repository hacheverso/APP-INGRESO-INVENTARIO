'use client';

import { useEffect, useRef, useState } from 'react';
import { createLabelSession, type LabelPair } from './label-pair';

const hints = {
    empty: 'Pon una sola caja, con la etiqueta dentro del recuadro.',
    'missing-upc': 'Falta el UPC. Deja visibles el UPC y el serial en la misma etiqueta.',
    'missing-serial': 'UPC leído. Acerca la etiqueta completa para que se lea también el serial.',
    review: 'Por revisar: hay varios códigos o el serial no es inequívoco. No se contó la caja.',
    checking: 'Confirmando el UPC y el serial…',
    remove: 'Retira la caja para continuar.',
    accepted: 'Par leído en la prueba. Retira la caja para continuar.',
    duplicate: 'Este serial ya se leyó en esta prueba. No se volvió a contar.',
};

export default function CameraPilot() {
    const video = useRef<HTMLVideoElement>(null);
    const stream = useRef<MediaStream | null>(null);
    const timer = useRef<number | null>(null);
    const generation = useRef(0);
    const audio = useRef<AudioContext | null>(null);
    const session = useRef(createLabelSession());
    const [camera, setCamera] = useState<'off' | 'starting' | 'on'>('off');
    const [status, setStatus] = useState<keyof typeof hints>('empty');
    const [error, setError] = useState('');
    const [count, setCount] = useState(0);
    const [last, setLast] = useState<LabelPair | null>(null);

    useEffect(() => {
        const halt = () => {
            generation.current++;
            if (timer.current !== null) window.clearTimeout(timer.current);
            timer.current = null;
            stream.current?.getTracks().forEach(track => track.stop());
            stream.current = null;
        };
        const whenHidden = () => {
            if (document.hidden) {
                halt();
                setCamera('off');
                setStatus('empty');
            }
        };
        document.addEventListener('visibilitychange', whenHidden);
        return () => {
            document.removeEventListener('visibilitychange', whenHidden);
            halt();
            void audio.current?.close().catch(() => {});
            audio.current = null;
        };
    }, []);

    function stop() {
        generation.current++;
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = null;
        stream.current?.getTracks().forEach(track => track.stop());
        stream.current = null;
        if (video.current) video.current.srcObject = null;
        setCamera('off');
        setStatus('empty');
    }

    function beep() {
        const ctx = audio.current;
        if (ctx?.state !== 'running') return;
        const oscillator = ctx.createOscillator();
        const volume = ctx.createGain();
        oscillator.frequency.value = 850;
        volume.gain.setValueAtTime(0.06, ctx.currentTime);
        volume.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.12);
        oscillator.connect(volume).connect(ctx.destination);
        oscillator.start();
        oscillator.stop(ctx.currentTime + 0.13);
    }

    async function start() {
        if (camera !== 'off') return;
        setError('');
        if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
            setError('Abre la prueba en un enlace HTTPS y permite el acceso a la cámara.');
            return;
        }
        try {
            if (!audio.current && window.AudioContext) audio.current = new AudioContext();
            void audio.current?.resume().catch(() => {});
        } catch { /* The visible confirmation works without sound. */ }
        const active = ++generation.current;
        session.current.resetView();
        setCamera('starting');
        setStatus('empty');
        let stage: 'camera' | 'decoder' = 'camera';
        try {
            const opened = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
            });
            if (active !== generation.current || !video.current) {
                opened.getTracks().forEach(track => track.stop());
                return;
            }
            const player = video.current;
            stream.current = opened;
            player.srcObject = opened;
            await player.play();
            if (active !== generation.current) return;
            stage = 'decoder';
            const { prepareZXingModule, readBarcodes } = await import('zxing-wasm/reader');
            if (active !== generation.current) return;
            const binary = await fetch('/camara/lector', { credentials: 'same-origin' });
            if (!binary.ok) throw new Error('Lector no disponible');
            const wasmBinary = await binary.arrayBuffer();
            if (active !== generation.current) return;
            await prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });
            if (active !== generation.current) return;
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (!ctx) throw new Error('No se puede leer el vídeo');
            setCamera('on');

            async function scan() {
                if (active !== generation.current) return;
                try {
                    if (player.readyState >= 2 && player.videoWidth && player.videoHeight && ctx) {
                        // Only the central 80% of the displayed image is considered.
                        const w = Math.floor(player.videoWidth * 0.8);
                        const h = Math.floor(player.videoHeight * 0.8);
                        const scale = Math.min(1, 1440 / Math.max(w, h));
                        const cw = Math.round(w * scale), ch = Math.round(h * scale);
                        if (canvas.width !== cw || canvas.height !== ch) {
                            canvas.width = cw; canvas.height = ch;
                        }
                        ctx.drawImage(player, (player.videoWidth - w) / 2, (player.videoHeight - h) / 2, w, h, 0, 0, cw, ch);
                        const codes = await readBarcodes(ctx.getImageData(0, 0, cw, ch), {
                            formats: ['EAN-13', 'UPC-A', 'Code128', 'Code39'],
                            maxNumberOfSymbols: 12,
                            tryHarder: true,
                        });
                        if (active !== generation.current) return;
                        const outcome = session.current.observe(codes.filter(code => code.isValid));
                        setStatus(outcome.kind);
                        if (outcome.kind === 'accepted') {
                            setLast(outcome.pair);
                            setCount(n => n + 1);
                            beep();
                        }
                    }
                    timer.current = window.setTimeout(scan, 220);
                } catch {
                    if (active !== generation.current) return;
                    stop();
                    setError('Se interrumpió la lectura. Puedes reiniciar la cámara o volver al lector de siempre.');
                }
            }
            void scan();
        } catch (e) {
            if (active !== generation.current) return;
            stop();
            setError(e instanceof DOMException && e.name === 'NotAllowedError'
                ? 'No hay acceso a la cámara. Habilítalo en los permisos del sitio e inténtalo de nuevo.'
                : stage === 'decoder'
                    ? 'No se pudo iniciar el lector. Inténtalo de nuevo o usa el lector habitual.'
                    : 'No se pudo abrir la cámara. Revisa que ninguna otra app la esté usando.');
        }
    }

    const tone = status === 'accepted' ? 'border-emerald-400 bg-emerald-400/10 text-emerald-100'
        : status === 'review' || status === 'duplicate' ? 'border-amber-300 bg-amber-300/10 text-amber-100'
            : 'border-slate-600 bg-slate-800 text-white';

    return (
        <main className="mx-auto min-h-dvh max-w-lg space-y-4 bg-slate-950 p-4 text-white sm:p-6">
            <a href="/" className="inline-flex min-h-11 items-center text-sm text-sky-300">← Volver al lector habitual</a>
            <header className="space-y-2">
                <p className="text-sm font-bold tracking-wide text-amber-300">PRUEBA · NO MUEVE INVENTARIO</p>
                <h1 className="text-3xl font-bold">Ingreso por cámara</h1>
                <p className="text-slate-300">Una caja a la vez. Pon el UPC y el serial juntos en el cuadro. La prueba no guarda imágenes ni seriales fuera de esta pantalla.</p>
            </header>
            <div className="relative overflow-hidden rounded-xl border border-slate-700 bg-black">
                <video ref={video} muted playsInline className="block h-auto min-h-32 w-full" aria-label="Vista previa de la cámara" />
                {camera === 'on' && <div className="pointer-events-none absolute inset-[10%] rounded-lg border-2 border-sky-300" aria-hidden="true" />}
                {camera !== 'on' && <div className="absolute inset-0 grid place-items-center text-slate-200">{camera === 'starting' ? 'Abriendo cámara y lector…' : 'Cámara apagada'}</div>}
            </div>
            <button type="button" className="min-h-12 w-full rounded-xl bg-sky-300 px-4 font-bold text-slate-950"
                onClick={camera === 'off' ? () => void start() : stop}>
                {camera === 'off' ? 'Activar cámara trasera' : 'Apagar cámara'}
            </button>
            {error && <p role="alert" className="rounded-xl border border-red-300 p-3 text-red-200">{error}</p>}
            <div aria-live="polite" aria-atomic="true" className={'rounded-xl border p-3 ' + tone}>
                <p>{camera === 'off' ? 'La cámara no se activa hasta que la autorices.' : hints[status]}</p>
                <p className="mt-1 font-bold">{count} {count === 1 ? 'lectura única' : 'lecturas únicas'} de prueba</p>
            </div>
            {last && <dl className="grid grid-cols-2 gap-2 rounded-xl bg-slate-900 p-3 text-sm">
                <div><dt className="text-slate-300">Último UPC</dt><dd className="break-all font-mono">{last.upc}</dd></div>
                <div><dt className="text-slate-300">Último serial</dt><dd className="break-all font-mono">{last.serial}</dd></div>
            </dl>}
        </main>
    );
}
