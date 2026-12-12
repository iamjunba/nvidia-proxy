export const MODELS = ["nvidia/nemotron-3-ultra-550b-a55b","nvidia/nemotron-3.5-lightning-30b","z-ai/glm-5.3-flash","deepseek-ai/deepseek-v4.1-flash","openai/gpt-oss-20b"];
const RURL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const RTOK = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function cors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return true; }
  return false;
}

export async function redis(cmd) {
  if (!RURL || !RTOK) throw new Error('Redis 환경변수 없음 (Vercel Storage에서 Upstash Redis 연결 필요)');
  const r = await fetch(RURL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + RTOK, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error('Redis: ' + j.error);
  return j.result;
}

export async function getJob(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return null;
  const v = await redis(['GET', 'job:' + id]);
  return v ? JSON.parse(v) : null;
}

export async function saveJob(job) {
  job.updated = Date.now();
  await redis(['SET', 'job:' + job.id, JSON.stringify(job), 'EX', 86400]);
}

// 끝난 작업에서 API 키를 지운다
export function scrub(job) {
  (job.agents || []).forEach((a) => { a.key = ''; });
}

// 다음 실행을 깨운다 (run.js는 바로 202를 돌려주고 실제 일은 백그라운드에서 한다)
export async function trigger(host, id, token) {
  await fetch('https://' + host + '/api/run?id=' + id, {
    method: 'POST',
    headers: { 'x-token': token },
  });
}

// NVIDIA 호출: 410/404는 다음 모델로, 429/5xx/네트워크 오류는 재시도
export async function llm(model, key, messages, deadline) {
  const order = [model].concat(MODELS.filter((m) => m !== model));
  let last = null;
  for (const m of order) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline ? deadline - Date.now() : 80000;
      if (left < 8000) throw new Error('DEADLINE');
      let r, t;
      try {
        r = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
          body: JSON.stringify({ model: m, messages, max_tokens: 1500, temperature: 0.7, stream: false }),
          signal: AbortSignal.timeout(Math.min(80000, left)),
        });
        t = await r.text();
      } catch (e) {
        last = e;
        await sleep(2500 * (attempt + 1));
        continue;
      }
      if (r.ok) {
        const j = JSON.parse(t);
        return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
      }
      if (r.status === 410 || r.status === 404) { last = new Error('HTTP ' + r.status + ' ' + m); break; }
      if (r.status === 429 || r.status >= 500) {
        last = new Error('HTTP ' + r.status + ' ' + t.slice(0, 150));
        await sleep(4000 * (attempt + 1));
        continue;
      }
      throw new Error('HTTP ' + r.status + ' ' + t.slice(0, 200));
    }
  }
  throw last || new Error('모든 모델 사용 불가');
}
