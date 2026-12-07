const connectionString=process.env.GALERIA_DATABASE_URL;
let pool=null;
if(connectionString){
  const {Pool}=require('pg');
  pool=new Pool({connectionString,max:2,connectionTimeoutMillis:10000,idleTimeoutMillis:10000,query_timeout:15000,statement_timeout:15000});
  pool.on('error',()=>console.warn('Conexão com o catálogo de álbuns interrompida.'));
}
const available=()=>!!pool;
const list=async()=>{
  if(!pool)return [];
  const result=await pool.query('SELECT album_key AS key, label FROM gallery_albums ORDER BY updated_at DESC, album_key LIMIT 2000');
  return result.rows;
};
async function save(albums,overwrite){
  if(!pool)throw Error('Database unavailable');
  if(albums.length){
    await pool.query('INSERT INTO gallery_albums (album_key,label) SELECT x.key,x.label FROM jsonb_to_recordset($1::jsonb) AS x(key text,label text) ON CONFLICT(album_key) '+(overwrite?'DO UPDATE SET label=EXCLUDED.label,updated_at=now()':'DO NOTHING'),[JSON.stringify(albums)]);
  }
  return list();
}
async function getShare(key){
  if(!pool)throw Error('Database unavailable');
  const result=await pool.query('SELECT share_url FROM gallery_albums WHERE album_key=$1',[key]);
  return result.rows[0]||null;
}
async function saveShare(key,url){
  if(!pool)throw Error('Database unavailable');
  return (await pool.query('UPDATE gallery_albums SET share_url=$2 WHERE album_key=$1',[key,url])).rowCount===1;
}
module.exports={available,list,save,getShare,saveShare};
