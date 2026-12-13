// 그림 생성 중계 (NVIDIA 이미지 서버는 브라우저에서 직접 못 불러서 필요)
export const config = { maxDuration: 120 };

const ALLOWED = ['black-forest-labs/flux-3-image-klein', 'black-forest-labs/flux.1-schnell', 'black-forest-labs/flux.2-klein-4b'];

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    if (!ALLOWED.includes(b.model)) return res.status(400).json({ error: '지원하지 않는 모델' });
    const r = await fetch('https://ai.api.nvidia.com/v1/genai/' + b.model, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: req.headers.authorization || '' },
      body: JSON.stringify(b.payload || {}),
    });
    const text = await r.text();
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/json');
    return res.status(r.status).send(text);
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }
}
