import { revalidateTag, unstable_cache } from 'next/cache';
import { after } from 'next/server';
import prisma from '@/lib/prisma';

/**
 * Copia guardada del catálogo que lee la hoja de Google (/api/products/export).
 *
 * La hoja pregunta cada 10 minutos. Sin esta copia, cada pregunta enciende la base de Neon,
 * que tarda unos 5 minutos en apagarse. Con ella, la base solo se abre cuando cambió un
 * producto o cuando la copia cumple 6 horas (por si alguien editó la base por fuera de la app).
 *
 * REGLA: toda ruta que cree, edite o borre filas de Product debe llamar a
 * renovarExportacion() después de guardar.
 */
const ETIQUETA = 'exportacion-productos';
// Next ignora dentro de after() una etiqueta que ya se renovó en la misma petición, así que
// la segunda renovación necesita la suya.
const ETIQUETA_SEGUNDA = 'exportacion-productos-segunda';
const HORAS_MAXIMO = 6;
const SEGUNDA_RENOVACION_MS = 3000;

export class UsuarioNoEncontrado extends Error {}

async function leerExportacion(email: string) {
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    // Se lanza (en vez de devolver null) para que "no existe" nunca quede guardado.
    if (!user) throw new UsuarioNoEncontrado(`No existe un usuario con el correo ${email}`);

    const products = await prisma.product.findMany({
        where: { userId: user.id },
        orderBy: { name: 'asc' }
    });

    return products.map(p => ({
        UPC: p.upc,
        SKU: p.sku,
        NOMBRE: p.name,
        CATEGORIA: p.category || '',
        IMAGEN: p.image || '',
        ULTIMO_COSTO_USD: p.lastCost || 0,
        CREADO: p.createdAt.toISOString(),
        ACTUALIZADO: p.updatedAt.toISOString(),
    }));
}

/** Catálogo del usuario tal como lo recibe la hoja. Solo abre la base si la copia no sirve. */
export const obtenerExportacion = unstable_cache(leerExportacion, ['exportacion-productos-v1'], {
    tags: [ETIQUETA, ETIQUETA_SEGUNDA],
    revalidate: HORAS_MAXIMO * 60 * 60,
});

/**
 * Descarta la copia: la próxima pregunta de la hoja lee la base.
 * Nunca lanza, para que un fallo aquí no afecte el guardado que ya se hizo.
 */
export function renovarExportacion() {
    const descartar = (etiqueta: string) => {
        try {
            revalidateTag(etiqueta, { expire: 0 });
        } catch (error) {
            console.error('No se pudo renovar la copia de la hoja:', error);
        }
    };

    descartar(ETIQUETA);
    // Si la hoja estaba leyendo la base justo al guardar, pudo dejar una copia con datos de
    // antes. Se descarta otra vez unos segundos después.
    try {
        after(async () => {
            await new Promise(listo => setTimeout(listo, SEGUNDA_RENOVACION_MS));
            descartar(ETIQUETA_SEGUNDA);
        });
    } catch (error) {
        console.error('No se pudo programar la segunda renovación de la copia:', error);
    }
}
