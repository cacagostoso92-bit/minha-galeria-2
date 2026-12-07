// Read-only, anonymous Google Photos shared-album viewer.
// This intentionally uses no Google account cookies or GoToHP credentials.
const crypto = require('node:crypto');
const shortHost='photos.app.goo.gl', photosHost='photos.google.com';
const idPattern=/^AF1Qip[A-Za-z0-9_-]{4,300}$/;
const mediaPattern=/^https:\/\/lh[0-9]+\.googleusercontent\.com\/pw\/[A-Za-z0-9_-]{10,2000}$/;
const cursorPattern=/^[A-Za-z0-9_-]{10,4096}$/;
const pages=new Map(),videoKeys=new Map();
const mediaKeyPattern=/^[A-Za-z0-9_-]{10,512}$/;
const userAgent='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
function shareUrl(value){
  if(typeof value!=='string'||value.length>2048)throw Error('Cole um link de compartilhamento válido do Google Fotos.');
  let u;try{u=new URL(value.trim());}catch{throw Error('Cole um link de compartilhamento válido do Google Fotos.');}
  if(u.protocol==='https:'&&!u.username&&!u.password&&!u.port){
    if(u.hostname===shortHost&&/^\/[A-Za-z0-9_-]{5,100}\/?$/.test(u.pathname)){
      return 'https://'+shortHost+u.pathname.replace(/\/$/,'');
    }
    const m=u.pathname.match(/^\/share\/(AF1Qip[A-Za-z0-9_-]{4,300})\/?$/),k=u.searchParams.get('key');
    if(u.hostname===photosHost&&m&&k&&/^[A-Za-z0-9_-]{5,300}$/.test(k))return 'https://'+photosHost+'/share/'+m[1]+'?key='+encodeURIComponent(k);
  }
  throw Error('Use o link compartilhado photos.app.goo.gl ou photos.google.com/share/… (não o endereço privado /album/).');
}
async function boundedText(r){
  if(!r.ok||!r.body)throw Error('Não foi possível abrir o álbum compartilhado no Google Fotos.');
  let bytes=0;const chunks=[];
  for await(const chunk of r.body){bytes+=chunk.length;if(bytes>12*1024*1024)throw Error('Resposta do Google Fotos muito grande.');chunks.push(Buffer.from(chunk));}
  return Buffer.concat(chunks).toString('utf8');
}
async function openShare(value,fetcher){
  let url=shareUrl(value);
  for(let i=0;i<5;i++){
    const r=await fetcher(url,{headers:{'User-Agent':url.includes(shortHost)?'Mozilla/5.0':userAgent},redirect:'manual',signal:AbortSignal.timeout(20000)});
    if([301,302,303,307,308].includes(r.status)){
      const next=r.headers.get('location');await r.body?.cancel();
      if(!next)throw Error('Link compartilhado inválido.');
      url=shareUrl(new URL(next,url).href);continue;
    }
    const u=new URL(url);if(u.hostname!==photosHost)throw Error('Não foi possível resolver o link compartilhado.');
    const html=await boundedText(r);
    return {url,html,albumId:u.pathname.split('/').at(-1),key:u.searchParams.get('key'),fsid:html.match(/"FdrFJe":"(-?\d+)"/)?.[1],build:html.match(/boq_photosuiserver_[0-9._a-zA-Z]+/)?.[0]};
  }
  throw Error('O Google Fotos devolveu muitos redirecionamentos.');
}
// Extract JSON arrays without executing the scripts from remote HTML.
function jsonArray(text,start){
  if(text[start]!=='[')return null;let depth=0,quoted=false,escaped=false;
  for(let i=start;i<text.length;i++){
    const c=text[i];if(quoted){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;continue;}
    if(c==='"'){quoted=true;continue;}
    if(c==='['||c==='{')depth++;
    if(c===']'||c==='}')depth--;
    if(depth===0){try{return JSON.parse(text.slice(start,i+1));}catch{return null;}}
  }
  return null;
}
function parsePayload(data,id){
  if(!Array.isArray(data)||!Array.isArray(data[3])||data[3][0]!==id||!(Array.isArray(data[1])||data[1]===null))return null;
  const items=[],seen=new Set();
  for(const row of data[1]||[]){
    const base=row?.[1]?.[0];
    if(typeof base!=='string'||!mediaPattern.test(base)||seen.has(base))continue;
    seen.add(base);
    const meta=row.find(x=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.hasOwn(x,'76647426'));
    const duration=Number(meta?.['76647426']?.[0]);
    items.push({mediaKey:meta&&typeof row[0]==='string'&&mediaKeyPattern.test(row[0])?row[0]:null,id:crypto.createHash('sha256').update(base).digest('hex').slice(0,24),thumb:base+'=w440-h320-c',src:base+(meta?'=dv':'=w1800-h1800'),original:base+'=d',video:!!meta,duration:Number.isFinite(duration)&&duration>0?duration:null});
  }
  // Do not silently call an unrecognized non-empty album empty.
  if(data[1]?.length&&!items.length)return null;
  const cursor=typeof data[2]==='string'&&cursorPattern.test(data[2])?data[2]:null;
  return {items,cursor,title:typeof data[3][1]==='string'?data[3][1].slice(0,150):''};
}
function parseHtml(html,id){
  const pattern=/AF_initDataCallback\(\s*\{[\s\S]*?\bdata:\s*(\[)/g;
  for(const match of html.matchAll(pattern)){
    const data=jsonArray(html,match.index+match[0].length-1);
    const result=parsePayload(data,id);if(result)return result;
  }
  return null;
}
async function rpc(state,cursor,fetcher){
  if(!state.fsid||!state.build)throw Error('O Google não disponibilizou a listagem deste álbum.');
  const qs=new URLSearchParams({rpcids:'snAcKc','source-path':'/share/'+state.albumId,'f.sid':state.fsid,bl:state.build,hl:'en-US','soc-app':'165','soc-platform':'1','soc-device':'1',_reqid:String(100000+crypto.randomInt(800000)),rt:'c'});
  const body=new URLSearchParams({'f.req':JSON.stringify([[['snAcKc',JSON.stringify([state.albumId,cursor,null,state.key]),null,'generic']]])});
  const r=await fetcher('https://photos.google.com/_/PhotosUi/data/batchexecute?'+qs,{method:'POST',body,headers:{'User-Agent':userAgent,'Content-Type':'application/x-www-form-urlencoded;charset=UTF-8','X-Same-Domain':'1',Origin:'https://photos.google.com',Referer:'https://photos.google.com/'},redirect:'error',signal:AbortSignal.timeout(20000)});
  const raw=await boundedText(r);
  for(const match of raw.matchAll(/\[\["wrb\.fr"/g)){
    const arr=jsonArray(raw,match.index);
    const row=arr?.find(x=>x?.[0]==='wrb.fr'&&x?.[1]==='snAcKc'&&typeof x[2]==='string');
    if(row){const parsed=parsePayload(JSON.parse(row[2]),state.albumId);if(parsed)return parsed;}
  }
  throw Error('O Google não retornou uma lista de mídias reconhecível. Confira se o link ainda funciona.');
}
function resultPage(album,state,result){
  let next=null;
  for(const [k,v] of pages)if(v.expiry<Date.now())pages.delete(k);
  if(result.cursor){
    while(pages.size>=100)pages.delete(pages.keys().next().value);
    next=crypto.randomUUID();
    pages.set(next,{...state,html:undefined,album,cursor:result.cursor,expiry:Date.now()+15*60*1000});
  }
  const items=result.items.map(({mediaKey,...item})=>{
    if(item.video&&mediaKey){
      while(videoKeys.size>=25000)videoKeys.delete(videoKeys.keys().next().value);
      videoKeys.set(item.id,{key:mediaKey,expiry:Date.now()+2*60*60*1000});
      item.fallback=true;
    }
    return item;
  });
  return {configured:true,title:result.title,items,next};
}
async function firstPage(album,url,fetcher=fetch){
  const state=await openShare(url,fetcher);
  const result=parseHtml(state.html,state.albumId)||await rpc(state,null,fetcher);
  return resultPage(album,state,result);
}
async function nextPage(album,token,fetcher=fetch){
  const state=pages.get(token);
  if(!state||state.album!==album||state.expiry<Date.now())throw Error('Listagem expirada. Atualize o álbum.');
  const result=await rpc(state,state.cursor,fetcher);
  if(result.cursor===state.cursor)result.cursor=null;
  return resultPage(album,state,result);
}
function getVideoKey(id){
  const entry=videoKeys.get(id);
  if(!entry||entry.expiry<Date.now()){videoKeys.delete(id);return null;}
  return entry.key;
}
module.exports={shareUrl,firstPage,nextPage,parseHtml,parsePayload,getVideoKey};

