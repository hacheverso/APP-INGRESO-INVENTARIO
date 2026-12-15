import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { isIP } from 'node:net';
import { PhotoError } from './photo-match';

export async function downloadPhoto(source:string):Promise<Blob>{
    const invalid=new PhotoError('Usa un enlace HTTPS directo y público a una foto JPG, PNG o WebP de hasta 8 MB.');
    if(!/^https:\/\//i.test(source)||source.length>2048) throw invalid;
    const url=new URL(source);
    if(url.username||url.password||url.port||url.hash||isIP(url.hostname)||url.hostname.includes(':')) throw invalid;
    const {address}=await lookup(url.hostname,{family:4});
    const [a,b]=address.split('.').map(Number);
    if(!isIP(address)||[0,10,127].includes(a)||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||
        a===192&&[0,168].includes(b)||a===100&&b>=64&&b<=127||a===198&&[18,19].includes(b)) throw invalid;
    return new Promise((resolve,reject)=>{
        const req=get(url,{agent:false,family:4,lookup:(_host,_opts,cb)=>cb(null,address,4),signal:AbortSignal.timeout(9000)},res=>{
            const type=res.headers['content-type']?.split(';')[0];
            if(res.statusCode!==200 || !type || !['image/jpeg','image/png','image/webp'].includes(type)){
                res.destroy();reject(invalid);return;
            }
            let size=0;
            const chunks:Buffer[]=[];
            res.on('error',()=>reject(invalid));
            res.on('data',(buf:Buffer)=>{
                size+=buf.length;
                if(size>8*1024*1024){res.destroy();reject(invalid);return;}
                chunks.push(buf);
            });
            res.on('end',()=>{
                const data=Buffer.concat(chunks);
                const valid=type==='image/jpeg'?data.subarray(0,3).toString('hex')==='ffd8ff':
                    type==='image/png'?data.subarray(0,8).toString('hex')==='89504e470d0a1a0a':
                    data.toString('ascii',0,4)==='RIFF' && data.toString('ascii',8,12)==='WEBP';
                if(!valid) reject(invalid);
                else resolve(new Blob([new Uint8Array(data)],{type}));
            });
        });
        req.on('error',()=>reject(invalid));
    });
}

export async function sendPhoto(id:string,blob:Blob){
    const base=process.env.HOLDED_API_BASE_URL||'https://api.holded.com/api/invoicing/v1';
    const form=new FormData();
    form.append('image',blob,'producto.'+blob.type.split('/')[1]);
    const response=await fetch(base+'/products/'+encodeURIComponent(id)+'/image',{
        method:'PUT',headers:{key:process.env.HOLDED_API_KEY!},body:form,signal:AbortSignal.timeout(15000),redirect:'error'
    });
    const result=await response.json().catch(()=>null);
    if(!response.ok||result?.status===0||result?.success===false) throw new PhotoError('Holded rechazó la foto.');
}
