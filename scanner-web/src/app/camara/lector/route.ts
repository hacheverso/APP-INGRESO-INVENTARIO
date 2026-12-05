import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const runtime = 'nodejs';

export async function GET() {
    if (process.env.NEXT_PUBLIC_INGRESADOS_CAMERA_PILOT !== '1') {
        return new Response(null, { status: 404 });
    }
    const binary = await readFile(join(process.cwd(), 'node_modules/zxing-wasm/dist/reader/zxing_reader.wasm'));
    return new Response(new Uint8Array(binary), {
        headers: { 'Content-Type': 'application/wasm', 'Cache-Control': 'private, max-age=3600' },
    });
}
