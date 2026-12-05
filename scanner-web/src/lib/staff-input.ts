export type StaffUnit = { upc: string; serial: string };
export const PIN_RULE = /^\d{10}$/;
export const UPC_RULE = /^[A-Z0-9._/-]{3,48}$/;
export const SERIAL_RULE = /^[A-Z0-9._/-]{6,48}$/;
export const UUID_RULE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function cleanText(v: unknown, max: number) {
    return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max && !/[\u0000-\u001F\u007F]/.test(v) ? v.trim() : '';
}
export function unitsOf(v: unknown): StaffUnit[] | null {
    if (!Array.isArray(v) || v.length < 1 || v.length > 150) return null;
    const seen = new Set<string>();
    const units: StaffUnit[] = [];
    for (const line of v) {
        if (!line || typeof line !== 'object') return null;
        const upc = cleanText(line.upc, 48).toUpperCase();
        const serial = cleanText(line.serial, 48).toUpperCase();
        if (!UPC_RULE.test(upc) || !SERIAL_RULE.test(serial) || upc === serial || seen.has(serial)) return null;
        seen.add(serial); units.push({ upc, serial });
    }
    return units;
}
