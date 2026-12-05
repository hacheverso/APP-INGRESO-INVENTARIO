export type Code = { format: string; text: string };
export type LabelPair = { upc: string; serial: string };
type Detection = { kind: 'empty' | 'missing-upc' | 'missing-serial' | 'review' } | { kind: 'pair'; pair: LabelPair };

function normalizeGtin(value: string): string | null {
    if (!/^\d{12,13}$/.test(value)) return null;
    const digits = [...value].map(Number);
    const check = digits.pop();
    const sum = digits.reverse().reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0);
    if ((10 - sum % 10) % 10 !== check) return null;
    return value.length === 13 && value.startsWith('0') ? value.slice(1) : value;
}

export function inspectLabel(codes: Code[]): Detection {
    if (codes.length === 0) return { kind: 'empty' };
    const upcs = new Set<string>();
    const serials = new Set<string>();
    let hasAmbiguousSerial = false;
    for (const code of codes) {
        const format = code.format.toUpperCase().replaceAll('-', '').replaceAll('_', '');
        const value = code.text.trim().toUpperCase();
        if (format === 'UPCA' || format === 'EAN13') {
            const upc = normalizeGtin(value);
            if (upc) upcs.add(upc);
        } else if (format === 'CODE128' || format === 'CODE39' || format.startsWith('CODE39')) {
            // In this pilot, bare serial-like codes are for review, never guessed.
            const explicit = /^(?:S\/N|SN|SERIAL)[\s:#-]+([A-Z0-9]{6,24})$/.exec(value)?.[1];
            // Apple carton barcodes can include a leading S separate from the serial.
            const apple = /^S([A-Z0-9]{10}|[A-Z0-9]{12})$/.exec(value)?.[1];
            const candidate = explicit ?? apple;
            if (candidate && !/^\d+$/.test(candidate)) serials.add(candidate);
            else if (!/^(?:IMEI|MEID|ICCID|EID|UPC|EAN)\b/.test(value) && /^[A-Z0-9]{8,24}$/.test(value) && /[A-Z]/.test(value) && /\d/.test(value)) hasAmbiguousSerial = true;
        }
    }
    if (upcs.size > 1 || serials.size > 1 || hasAmbiguousSerial) return { kind: 'review' };
    if (upcs.size === 0) return { kind: 'missing-upc' };
    if (serials.size === 0) return { kind: 'missing-serial' };
    return { kind: 'pair', pair: { upc: [...upcs][0], serial: [...serials][0] } };
}

export function createLabelSession() {
    const seen = new Set<string>();
    let lastKey = '';
    let repeats = 0;
    let clearFrames = 0;
    let locked = false;
    return {
        resetView() { lastKey = ''; repeats = 0; clearFrames = 0; locked = false; },
        observe(codes: Code[]) {
            const detection = inspectLabel(codes);
            if (locked) {
                clearFrames = detection.kind === 'empty' ? clearFrames + 1 : 0;
                if (clearFrames < 4) return { kind: 'remove' as const };
                locked = false; clearFrames = 0;
                return { kind: 'empty' as const };
            }
            if (detection.kind !== 'pair') {
                lastKey = ''; repeats = 0;
                return detection;
            }
            const { pair } = detection;
            const key = pair.upc + ':' + pair.serial;
            repeats = key === lastKey ? repeats + 1 : 1;
            lastKey = key;
            if (repeats < 2) return { kind: 'checking' as const };
            locked = true; lastKey = ''; repeats = 0;
            if (seen.has(pair.serial)) return { kind: 'duplicate' as const, pair };
            seen.add(pair.serial);
            return { kind: 'accepted' as const, pair };
        },
    };
}
