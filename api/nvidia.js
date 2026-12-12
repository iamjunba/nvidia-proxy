export const maxDuration = 300;
// Vercel Serverless Function - 【entity-NVIDIA¦canonical_name=NVIDIA】 프록시
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const apiKey = req.headers.authorization?.replace('Bearer ', '')
    || process.env.NVIDIA_API_KEY;

  if (!apiKey) return res.status(401).json({ error: 'No API key' });

  // ?path=/v1/chat/completions 로 받음
  const path = req.query.path || '/v1/chat/completions';
  const url = `https://integrate.api.nvidia.com${path}`;

  const r = await fetch(url, {
    method: req.method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: req.method === 'GET' ? undefined : JSON.stringify(req.body),
  });

  const text = await r.text();
  res.status(r.status);
  res.setHeader('Content-Type', 'application/json');
  return res.send(text);
}
