import { SignJWT, importPKCS8 } from 'jose';
import { photoRows, PhotoError, type Identity } from './photo-match';

const endpoint='https://sheets.googleapis.com/v4/spreadsheets/';
const book='1QxOrGN47Xp6dEhSnsBAaRTtOl39yEYq4swDmqukrJfI';
const mirror='1u2HnPRBKE4fhfrZiU7HSk6CJLTy7dW22NMRRHS2I22s';
const tab=929603601;
export async function sheetsClient() {
    const raw=process.env.PHOTO_GOOGLE_CREDENTIALS;
    if(!raw) throw new PhotoError('Falta conectar Google Sheets en Ingresados.');
    const {client_email,private_key}=JSON.parse(raw);
    const tokenUrl='https://oauth2.googleapis.com/token';
    const assertion=await new SignJWT({scope:'https://www.googleapis.com/auth/spreadsheets'})
        .setProtectedHeader({alg:'RS256'}).setIssuer(client_email).setAudience(tokenUrl)
        .setIssuedAt().setExpirationTime('5m').sign(await importPKCS8(private_key,'RS256'));
    const token=await fetch(tokenUrl,{method:'POST',signal:AbortSignal.timeout(8000),
        body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion})});
    if(!token.ok) throw new PhotoError('Google no autorizó la conexión.');
    const auth='Bearer '+(await token.json()).access_token;
    async function request(path:string,body?:object){
        const response=await fetch(endpoint+path,{headers:{Authorization:auth,'Content-Type':'application/json'},
            method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,cache:'no-store',signal:AbortSignal.timeout(10000)});
        if(!response.ok) throw new PhotoError('No se pudo confirmar el acceso a la hoja. Revisa los permisos y vuelve a consultar.');
        return response.json();
    }
    async function read(item:Identity){
        const result=await request(book+'/values:batchGet?ranges=PRODUCTOS!A1:E&valueRenderOption=FORMULA');
        const [headers,...rows]=result.valueRanges[0].values;
        if(headers.slice(0,5).join('|')!=='UPC|SKU|NOMBRE|CATEGORIA|URL') throw new PhotoError('Cambió la estructura de PRODUCTOS.');
        return photoRows(rows,item);
    }
    async function published(item:Identity){
        const data=await request(mirror+'/values/LISTA%20EN%20VIVO!A2:C');
        const urls=[...new Set<string>((data.values||[]).filter((r:string[])=>String(r[2]).trim().toUpperCase()===item.NOMBRE.trim().toUpperCase()).map((r:string[])=>r[0]))];
        return urls.length===1 && /^https?:\/\//i.test(urls[0]) ? urls[0] : null;
    }
    async function write(item:Identity,expected:ReturnType<typeof photoRows>,url:string){
        const now=await read(item);
        if(JSON.stringify(now)!==JSON.stringify(expected)) throw new PhotoError('La hoja cambió. Revisa la foto de nuevo.');
        const requests=now.filter(r=>r.previous!==url).map(r=>({updateCells:{
            start:{sheetId:tab,rowIndex:r.row-1,columnIndex:4},
            rows:[{values:[{userEnteredValue:{stringValue:url}}]}],fields:'userEnteredValue'
        }}));
        if(requests.length) await request(book+':batchUpdate',{requests});
        const after=await read(item);
        if(after.length!==now.length || after.some(r=>r.previous!==url)) throw new PhotoError('No se pudo verificar la foto en PRODUCTOS.');
    }
    return {read,write,published};
}
