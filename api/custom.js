export const maxDuration = 300;
// HF(huggingface.co, *.hf.space)와 CUSTOM_ALLOW 환경변수(쉼표로 구분한 호스트)에 적은 주소만 중계해.
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-target-url');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  let u;
  try { u = new URL(String(req.headers['x-target-url'] || '')); } catch (e) { return res.status(400).json({ error: 'x-target-url 필요' }); }
  const extra = (process.env.CUSTOM_ALLOW || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = u.protocol === 'https:' && (/(^|\.)hf\.space$/.test(u.hostname) || /(^|\.)huggingface\.(co|cloud)$/.test(u.hostname) || extra.includes(u.hostname));
  if (!ok) return res.status(403).json({ error: '허용 안 된 호스트: ' + u.hostname });
  const headers = { 'Content-Type': 'application/json' };
  if (req.headers.authorization) headers.Authorization = req.headers.authorization;
  try {
    const r = await fetch(u.toString(), { method: 'POST', headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(280000) });
    const t = await r.text();
    res.status(r.status);
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/json');
    return res.send(t);
  } catch (e) { return res.status(502).json({ error: e.message }); }
}