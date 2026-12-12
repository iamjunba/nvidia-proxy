export const maxDuration = 300;
export default async function handler(req,res){
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');
  if(req.method==='OPTIONS') return res.status(200).end();
  const apiKey = req.headers.authorization?.replace('Bearer ','') || process.env.NVIDIA_API_KEY;
  if(!apiKey) return res.status(401).json({error:'No API key'});
  const path = req.query.path || '/v1/chat/completions';
  const r = await fetch('https://integrate.api.nvidia.com'+path,{method:req.method,headers:{'Content-Type':'application/json','Authorization':'Bearer '+apiKey},body:req.method==='GET'?undefined:JSON.stringify(req.body)});
  const t = await r.text(); res.status(r.status); res.setHeader('Content-Type','application/json'); return res.send(t);
}
