export type Identity = { UPC: string; SKU: string; NOMBRE: string };
const norm = (value: unknown) => String(value ?? '').trim().replace(/\s+/g,' ').toUpperCase();
const barcode = (v: unknown) => norm(v).replace(/^0+(?=\d+$)/,'');
export class PhotoError extends Error {}
export function sameProduct(a:Identity,b:Identity) {
    return barcode(a.UPC)===barcode(b.UPC) && norm(a.SKU)===norm(b.SKU) && norm(a.NOMBRE)===norm(b.NOMBRE);
}
export function photoRows(rows: unknown[][], item: Identity) {
    const upc=barcode(item.UPC), sku=norm(item.SKU), name=norm(item.NOMBRE);
    if (!upc || !sku || !name || ['NO ENCONTRADO','0','N/A'].includes(upc))
        throw new PhotoError('Revisa el UPC, el SKU y el nombre.');
    const found: {row:number; previous:string}[]=[];
    const conflicts:number[]=[];
    rows.forEach(([UPC,SKU,NOMBRE,,url],i)=>{
        if (barcode(UPC)!==upc && norm(SKU)!==sku && norm(NOMBRE)!==name) return;
        if (barcode(UPC)!==upc || norm(SKU)!==sku || norm(NOMBRE)!==name) conflicts.push(i+2);
        else found.push({row:i+2,previous:String(url??'')});
    });
    if (conflicts.length) throw new PhotoError('Hay referencias distintas en PRODUCTOS. Revisa las filas '+conflicts.slice(0,10).join(', ')+'.');
    if (!found.length) throw new PhotoError('No se encontró la referencia en PRODUCTOS.');
    if (found.some(x=>x.previous.trim().startsWith('='))) throw new PhotoError('La foto depende de una fórmula. Revisa PRODUCTOS.');
    return found;
}
export function holdedTarget(items:{id:string;barcode:string;sku:string;name:string}[],product:Identity,linked?:string|null){
    const matches=items.filter(p=>barcode(p.barcode)===barcode(product.UPC)||norm(p.sku)===norm(product.SKU));
    const one=matches[0];
    if(matches.length!==1 || !one.id || (linked && linked!==one.id) ||
       !sameProduct({UPC:one.barcode,SKU:one.sku,NOMBRE:one.name},product))
        throw new PhotoError('Holded no tiene una coincidencia única de UPC, SKU y nombre. Revisa la referencia.');
    return one.id;
}
