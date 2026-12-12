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

// SSE 스트림을 읽어서 content 를 모은다. onDelta({text, think, thinkChars}) 로 실시간 알림
async function readStream(r, onDelta) {
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '', content = '', thinkChars = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (d === '[DONE]') continue;
      let j; try { j = JSON.parse(d); } catch (e) { continue; }
      const dl = j.choices && j.choices[0] && j.choices[0].delta;
      if (!dl) continue;
      if (dl.content) { content += dl.content; if (onDelta) onDelta({ text: content, think: false, thinkChars }); }
      else { const rc = dl.reasoning_content || dl.reasoning; if (rc) { thinkChars += rc.length; if (onDelta) onDelta({ text: content, think: true, thinkChars }); } }
    }
  }
  return content;
}

// NVIDIA 호출(스트리밍): 404/410/400/403/422/빈 응답은 다음 모델로, 429/5xx/네트워크 오류는 재시도
// info.model 에 실제로 답한 모델, opts.onDelta 로 실시간 글, opts.signal 로 중단('CANCELLED')
export async function llm(model, key, messages, deadline, info, opts) {
  opts = opts || {};
  const order = [model].concat(MODELS.filter((m) => m !== model));
  let last = null;
  for (const m of order) {
    const thinker = m.startsWith('z-ai/'); // GLM은 추론 모델: 생각하다 토큰이 바닥나 빈 답이 오는 걸 막는다
    for (let attempt = 0; attempt < 2; attempt++) {
      if (opts.signal && opts.signal.aborted) throw new Error('CANCELLED');
      const left = deadline ? deadline - Date.now() : 100000;
      if (left < 8000) throw new Error('DEADLINE');
      const body = { model: m, messages, max_tokens: thinker ? 4000 : 1500, temperature: 0.7, stream: true };
      if (thinker) body.reasoning_effort = 'low';
      const tsig = AbortSignal.timeout(Math.min(100000, left));
      const sig = opts.signal ? AbortSignal.any([tsig, opts.signal]) : tsig;
      let r, t, out = null;
      try {
        r = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
          body: JSON.stringify(body),
          signal: sig,
        });
        if (r.ok) out = await readStream(r, opts.onDelta);
        else t = await r.text();
      } catch (e) {
        if (opts.signal && opts.signal.aborted) throw new Error('CANCELLED');
        last = e;
        await sleep(2500 * (attempt + 1));
        continue;
      }
      if (r.ok) {
        out = String(out || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
        if (out) { if (info) info.model = m; return out; }
        last = new Error('빈 응답 ' + m);
        break; // 다음 모델로
      }
      if ([400, 403, 404, 410, 422].includes(r.status)) { last = new Error('HTTP ' + r.status + ' ' + m + ' ' + t.slice(0, 120)); break; }
      if (r.status === 429 || r.status >= 500) {
        last = new Error('HTTP ' + r.status + ' ' + t.slice(0, 150));
        await sleep(4000 * (attempt + 1));
        continue;
      }
      throw new Error('HTTP ' + r.status + ' ' + t.slice(0, 200)); // 401 등 키 문제
    }
  }
  throw last || new Error('모든 모델 사용 불가');
}
