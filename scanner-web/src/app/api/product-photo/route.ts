import {getSession} from '@/lib/auth';
import prisma from '@/lib/prisma';
import {listHoldedInventory,invalidateHoldedProductsCache} from '@/lib/holded';
import {sameProduct,holdedTarget,PhotoError} from '@/lib/photo-match';
import {sheetsClient} from '@/lib/photo-sheets';
import {downloadPhoto,sendPhoto} from '@/lib/photo-image';
import {createHash} from 'node:crypto';

export const maxDuration=60;
export async function POST(req:Request){
    const session=await getSession();
    if(!session || !process.env.JWT_SECRET || !process.env.PHOTO_EDITOR_EMAIL ||
       session.email.toLowerCase()!==process.env.PHOTO_EDITOR_EMAIL.trim().toLowerCase() ||
       !req.headers.get('content-type')?.startsWith('application/json') ||
       (req.headers.has('origin') && new URL(req.url).origin!==req.headers.get('origin')))
        return Response.json({error:'La edición de fotos requiere la cuenta autorizada y la conexión de Google.'},{status:403});
    let stage='';
    try {
        const {UPC,SKU,NOMBRE,IMAGEN,action,version,holdedId}=await req.json();
        if(![UPC,SKU,NOMBRE,IMAGEN].every(s=>typeof s==='string')||!UPC.trim()||!SKU.trim()||!NOMBRE.trim())
            throw new PhotoError('Faltan datos de la referencia.');
        const item={UPC,SKU,NOMBRE};
        const userId=session.userId;
        const db=await prisma.product.findUnique({where:{upc_userId:{upc:UPC,userId}}});
        if(db && !sameProduct(item,{UPC:db.upc,SKU:db.sku,NOMBRE:db.name})) throw new PhotoError('La referencia cambió. Vuelve a abrir el producto.');
        const sheets=await sheetsClient();
        const rows=await sheets.read(item);
        const current=createHash('sha256').update(JSON.stringify([item,rows,db?.updatedAt,IMAGEN,holdedId])).digest('hex');
        if(action==='preview') return Response.json({rows,version:current,published:await sheets.published(item)});
        if(action!=='apply'||current!==version) throw new PhotoError('La referencia cambió. Revisa de nuevo antes de guardar.');
        const target=holdedTarget(await listHoldedInventory(true),item,db?.holdedId||holdedId);
        if(holdedId && target!==holdedId) throw new PhotoError('La ficha abierta no corresponde al producto de Holded.');
        const photo=await downloadPhoto(IMAGEN);
        await prisma.$transaction(async tx=>{
            await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${'foto:'+SKU.trim().toUpperCase()}))`;
            const fresh=await tx.product.findUnique({where:{upc_userId:{upc:UPC,userId}}});
            if(fresh?.updatedAt.getTime()!==db?.updatedAt.getTime() || JSON.stringify(await sheets.read(item))!==JSON.stringify(rows))
                throw new PhotoError('Otro equipo modificó la ficha. Revisa la foto de nuevo.');
            if(db){
                const result=await tx.product.updateMany({where:{id:db.id,userId,updatedAt:db.updatedAt},data:{image:IMAGEN}});
                if(result.count!==1) throw new PhotoError('El producto cambió. Vuelve a abrirlo.');
            }else{
                throw new PhotoError('La referencia aún no tiene una ficha local en Ingresados.');
            }
            stage='Revisa Holded antes de reintentar. ';
            await sendPhoto(target,photo);
            stage='Holded recibió la foto. Falta confirmar PRODUCTOS e Ingresados. ';
            await sheets.write(item,rows,IMAGEN);
            stage='Holded y PRODUCTOS recibieron la foto. Verifica Ingresados. ';
        },{timeout:42000,maxWait:3000});
        invalidateHoldedProductsCache();
        return Response.json({success:true,published:await sheets.published(item).catch(()=>null)});
    }catch(e){
        return Response.json({error:stage+(e instanceof PhotoError?e.message:'No se pudo confirmar la sincronización. Vuelve a consultar la ficha.')},{status:409});
    }
}
