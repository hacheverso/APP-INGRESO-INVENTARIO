import test from 'node:test';
import assert from 'node:assert/strict';
import {photoRows,holdedTarget} from '../src/lib/photo-match.ts';
const item={UPC:'045496885816',SKU:'NS',NOMBRE:'Switch'};
const row=[45496885816,'NS','Switch','Gaming','https://example.org/a'];
test('conserva dos filas y el cero inicial del UPC',()=>{
    assert.deepEqual(photoRows([row,[...row.slice(0,4),'b']],item),[{row:2,previous:row[4]},{row:3,previous:'b'}]);
});
for(const i of [0,1,2])test('rechaza conflicto en campo '+i,()=>{
    const copy=[...row];copy[i]='otro';assert.throws(()=>photoRows([row,copy],item));
});
test('sin coincidencias, fórmulas o códigos inválidos',()=>{
    assert.throws(()=>photoRows([],item));
    assert.throws(()=>photoRows([[...row.slice(0,4),'=IMAGE(A1)']],item));
    assert.throws(()=>photoRows([row],{...item,UPC:'No encontrado'}));
});
test('Holded exige un único registro y respeta un vínculo previo',()=>{
    const a={barcode:item.UPC,sku:'NS',name:'Switch',id:'1'};
    assert.equal(holdedTarget([a],item),'1');
    assert.throws(()=>holdedTarget([a,a],item));
    assert.throws(()=>holdedTarget([a],item,'2'));
    assert.throws(()=>holdedTarget([],item));
});
