import { NextResponse } from 'next/server';
import { obtenerExportacion, UsuarioNoEncontrado } from '@/lib/export-snapshot';

export const dynamic = 'force-dynamic';

/**
 * Exportación del catálogo para Google Sheets (Apps Script).
 * GET /api/products/export?token=SHEETS_EXPORT_TOKEN&email=correo@delusuario
 *
 * Protegido con un token compartido (variable de entorno SHEETS_EXPORT_TOKEN)
 * porque Apps Script no puede autenticarse con la cookie de sesión.
 *
 * Responde con una copia guardada que se renueva al cambiar un producto (ver lib/export-snapshot).
 */
export async function GET(req: Request) {
    try {
        const url = new URL(req.url);
        const token = url.searchParams.get('token') || '';
        const email = (url.searchParams.get('email') || '').trim().toLowerCase();

        const expected = process.env.SHEETS_EXPORT_TOKEN;
        if (!expected) {
            return NextResponse.json({ success: false, error: 'SHEETS_EXPORT_TOKEN no está configurada en el servidor' }, { status: 500 });
        }
        if (token !== expected) {
            return NextResponse.json({ success: false, error: 'Token inválido' }, { status: 401 });
        }
        if (!email) {
            return NextResponse.json({ success: false, error: 'Falta el parámetro email' }, { status: 400 });
        }

        const data = await obtenerExportacion(email);
        return NextResponse.json({ success: true, count: data.length, data });
    } catch (error: any) {
        if (error instanceof UsuarioNoEncontrado) {
            return NextResponse.json({ success: false, error: error.message }, { status: 404 });
        }
        console.error('Error exportando productos:', error);
        return NextResponse.json({ success: false, error: error?.message || 'Error inesperado' }, { status: 500 });
    }
}
