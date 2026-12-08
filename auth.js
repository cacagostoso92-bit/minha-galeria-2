const crypto=require('node:crypto');
const net=require('node:net');
const fs=require('node:fs');
const path=require('node:path');

function createAuth({password,sessionSecret,externalUrl='',clock=Date.now}={}){
  const cookieName='galeria_session';
  const ttl=12*60*60*1000,rememberTtl=7*24*60*60*1000;
  const key=crypto.createHmac('sha256',sessionSecret||crypto.randomBytes(32)).update('galeria-session-v1\0'+(password||'')).digest();
  const loginHtml=fs.readFileSync(path.join(__dirname,'login.html'),'utf8');
  const expected=crypto.createHash('sha256').update('owner\0'+(password||'')).digest();
  const failures=new Map(),revoked=new Map();
  let globalFailure={count:0,until:0};
  const windowMs=10*60*1000;
  const sha=payload=>crypto.createHmac('sha256',key).update(payload).digest('base64url');
  const safeEqual=(a,b)=>a.length===b.length&&crypto.timingSafeEqual(a,b);
  function validCredentials(user,pass){
    return !!password&&typeof user==='string'&&typeof pass==='string'&&safeEqual(crypto.createHash('sha256').update(user+'\0'+pass).digest(),expected);
  }
  function issue(remember){
    const exp=clock()+(remember?rememberTtl:ttl),nonce=crypto.randomBytes(18).toString('base64url'),payload=exp+'.'+nonce;
    return payload+'.'+sha(payload);
  }
  function token(req){
    return String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='))?.slice(cookieName.length+1)||'';
  }
  function session(req){
    if(!password)return null;
    const value=token(req),m=value.match(/^(\d{13})\.([A-Za-z0-9_-]{24})\.([A-Za-z0-9_-]{43})$/);
    if(!m)return null;
    const exp=Number(m[1]);if(exp<=clock()||exp>clock()+rememberTtl)return null;
    if(revoked.get(m[2])>clock())return null;
    if(!safeEqual(Buffer.from(m[3]),Buffer.from(sha(m[1]+'.'+m[2]))))return null;
    return {exp,nonce:m[2]};
  }
  function secure(req){return externalUrl.startsWith('https://')||req.socket.encrypted||String(req.headers['x-forwarded-proto']||'').split(',')[0].trim()==='https';}
  function cookie(req,value,maxAge){
    return cookieName+'='+value+'; Path=/; HttpOnly; SameSite=Lax'+(secure(req)?'; Secure':'')+(maxAge!==undefined?'; Max-Age='+maxAge:'');
  }
  function redirect(res,url){res.writeHead(303,{Location:url});res.end();}
  function loginPage(res,error='',status=200){
    const messages={invalid:'Usuário ou senha incorretos. Tente novamente.',limited:'Muitas tentativas. Aguarde alguns minutos e tente novamente.',configuration:'O acesso ainda não está configurado. Contate o administrador.',request:'Não foi possível validar a solicitação. Tente novamente.'};
    const msg=Object.hasOwn(messages,error)?messages[error]:'';
    const html=loginHtml.replace('<!--LOGIN_MESSAGE-->',msg?'<p class="error" role="alert">'+msg+'</p>':'');
    res.writeHead(status,{'Content-Type':'text/html; charset=utf-8'});res.end(html);
  }
  function sameOrigin(req){
    const site=req.headers['sec-fetch-site'],o=req.headers.origin;
    // A previously loaded page may still have Referrer-Policy: no-referrer,
    // which causes real browser form posts to have Origin: null.
    // Only the browser-controlled same-origin metadata can authorize those.
    if(site&&site!=='same-origin')return false;
    if(o==='null')return site==='same-origin';
    if(!o)return !site||site==='same-origin';
    return externalUrl?o===externalUrl:['http://'+req.headers.host,'https://'+req.headers.host].includes(o);
  }
  function client(req){
    const forwarded=String(req.headers['x-forwarded-for']||'').split(',').at(-1).trim();
    return externalUrl&&net.isIP(forwarded)?forwarded:(req.socket.remoteAddress||'unknown');
  }
  function limited(ip){
    if(globalFailure.until<=clock())globalFailure={count:0,until:clock()+windowMs};
    const f=failures.get(ip);
    return globalFailure.count>=80||!!(f&&f.until>clock()&&f.count>=8);
  }
  function failed(ip){
    const old=failures.get(ip);
    if(!old||old.until<=clock()){
      if(failures.size>=1000)failures.delete(failures.keys().next().value);
      failures.set(ip,{count:1,until:clock()+windowMs});
    }else old.count++;
    globalFailure.count++;
  }
  async function readForm(req){
    if(!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type']||''))throw Error('Tipo inválido');
    if(Number(req.headers['content-length'])>8192)throw Error('Formulário grande');
    const chunks=[];let size=0;
    for await(const chunk of req){size+=chunk.length;if(size>8192)throw Error('Formulário grande');chunks.push(chunk);}
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  }
  async function handle(req,res,url){
    if(url.pathname!=='/login'&&url.pathname!=='/logout')return false;
    if(req.method==='GET'&&url.pathname==='/login'){
      if(session(req))redirect(res,'/');
      else loginPage(res,password?url.searchParams.get('error'):'configuration',password?200:503);
      return true;
    }
    if(req.method!=='POST'){res.writeHead(405,{Allow:url.pathname==='/login'?'GET, POST':'POST'});res.end();return true;}
    if(!sameOrigin(req)){console.warn('Login: origem da solicitação rejeitada.');loginPage(res,'request',403);return true;}
    if(url.pathname==='/logout'){
      const old=session(req);
      if(old){
        for(const [nonce,exp] of revoked)if(exp<=clock())revoked.delete(nonce);
        if(revoked.size>=5000)revoked.delete(revoked.keys().next().value);
        revoked.set(old.nonce,old.exp);
      }
      res.setHeader('Set-Cookie',cookie(req,'',0));redirect(res,'/login');return true;
    }
    if(!password){loginPage(res,'configuration',503);return true;}
    const ip=client(req);
    if(limited(ip)){res.setHeader('Retry-After','600');loginPage(res,'limited',429);return true;}
    try{
      const form=await readForm(req);
      if(!validCredentials(form.get('username'),form.get('password'))){
        failed(ip);redirect(res,'/login?error=invalid');return true;
      }
      failures.delete(ip);
      const remember=form.get('remember')==='yes';
      res.setHeader('Set-Cookie',cookie(req,issue(remember),remember?Math.floor(rememberTtl/1000):undefined));
      redirect(res,'/');
    }catch{console.warn('Login: formulário inválido.');if(!res.destroyed)loginPage(res,'request',400);}
    return true;
  }
  function authorize(req,res,url){
    if(session(req))return true;
    if(req.method==='GET'&&url.pathname==='/'){redirect(res,'/login');return false;}
    res.writeHead(password?401:503,{'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify({error:password?'Entre na sua conta para continuar.':'Configure APP_PASSWORD no Render.'}));
    return false;
  }
  return {handle,authorize};
}
module.exports={createAuth};
