export const maxDuration = 300;

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // 1번 호출 = 에이전트 1명만. 팀 전체를 여기서 다 돌리면 300초 넘어서 잘림.
  const { agent, context } = req.body || {};
  const apiKey = req.headers.authorization?.replace('Bearer ', '')
    || process.env.NVIDIA_API_KEY;
  if (!apiKey) return res.status(401).json({ error: 'No API key' });

  const models = [
    "nvidia/nemotron-3-ultra-550b-a55b",
    "nvidia/nemotron-3.5-lightning-30b",
    "z-ai/glm-5.3-flash",
    "deepseek-ai/deepseek-v4.1-flash",
    "openai/gpt-oss-20b"
  ];

  for (const m of [agent.model, ...models.filter(x => x !== agent.model)]) {
    const r = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: m,
        messages: [
          { role: 'system', content: `너는 ${agent.name}야. 역할: ${agent.role}` },
          { role: 'user', content: context }
        ],
        max_tokens: 1200, temperature: 0.7, stream: false
      })
    });
    const t = await r.text();
    if (r.ok) return res.status(200).json({
      output: JSON.parse(t).choices[0].message.content,
      model: m, agent: agent.name
    });
    if (r.status === 410 || r.status === 404) continue; // 단종 모델이면 다음 모델로
    return res.status(r.status).send(t);
  }
  return res.status(410).json({ error: 'All models unavailable' });
}
