const crypto=require('node:crypto');
const audience='minha-galeria-uploader';
const maxTTL=15*60;
function mac(secret,payload){return crypto.createHmac('sha256',secret).update(payload).digest('base64url');}
function issue(secret,now=Date.now()){
  if(typeof secret!=='string'||secret.length<32)throw Error('Configure UPLOAD_BRIDGE_SECRET (mínimo 32 caracteres).');
  const body=Buffer.from(JSON.stringify({aud:audience,exp:Math.floor(now/1000)+maxTTL})).toString('base64url');
  return body+'.'+mac(secret,body);
}
function verify(secret,header,now=Date.now()){
  if(typeof secret!=='string'||secret.length<32||typeof header!=='string'||header.length>1200)return false;
  const parts=/^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(header);
  if(!parts)return false;
  try{
    const expected=Buffer.from(mac(secret,parts[1])),actual=Buffer.from(parts[2]);
    if(expected.length!==actual.length||!crypto.timingSafeEqual(expected,actual))return false;
    const payload=JSON.parse(Buffer.from(parts[1],'base64url').toString('utf8')),seconds=Math.floor(now/1000);
    return payload.aud===audience&&Number.isSafeInteger(payload.exp)&&payload.exp>seconds&&payload.exp<=seconds+maxTTL+30;
  }catch{return false;}
}
module.exports={issue,verify};
