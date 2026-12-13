export const MODELS = ["nvidia/nemotron-3-ultra-550b-a55b", "nvidia/nemotron-3.5-lightning-30b-a3b", "z-ai/glm-5.3-flash", "moonshotai/kimi-k3.1-pro", "minimaxai/minimax-m3.1-flash", "mistralai/mistral-large-4-1t-a52b", "stepfun-ai/step-5-preview", "poolside/laguna-xs-2.1", "nvidia/nemotron-3.5-super-vl-120b-a12b"];
// 예전 이름으로 저장된 모델 ID를 정식 ID로 바꿔준다
const ALIAS = { 'nvidia/nemotron-3.5-lightning-30b': 'nvidia/nemotron-3.5-lightning-30b-a3b' };
export const normModel = (m) => ALIAS[m] || m;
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
async function readStream(r, onDelta, onChunk, meta) {
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '', content = '', thinkChars = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (onChunk) onChunk();
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (d === '[DONE]') continue;
      let j; try { j = JSON.parse(d); } catch (e) { continue; }
      if (meta && j.choices && j.choices[0] && j.choices[0].finish_reason) meta.finish = j.choices[0].finish_reason;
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
  const list = opts.models && opts.models.length ? opts.models : MODELS;
  const first = list.includes(normModel(model)) ? normModel(model) : list[0];
  const order = [first].concat(list.filter((m) => m !== first));
  let last = null;
  for (const m of order) {
    let full = opts.resume || '', parts = 0, small = false;
    const thinker = m.startsWith('z-ai/'); // GLM은 추론 모델: 생각하다 토큰이 바닥나 빈 답이 오는 걸 막는다
    const lightning = m.indexOf('nemotron-3.5-lightning') >= 0; // 라이트닝은 생각 모드를 꺼야 빠르다
    for (let attempt = 0; attempt < 2; attempt++) {
      if (opts.signal && opts.signal.aborted) throw new Error('CANCELLED');
      const left = deadline ? deadline - Date.now() : 100000;
      if (left < 8000) throw Object.assign(new Error('DEADLINE'), { partial: full });
      const msgs = full ? messages.concat({ role: 'assistant', content: full }, { role: 'user', content: '글이 중간에 잘렸어. 설명이나 코드블록 시작 표시 없이, 끊긴 글자 바로 다음부터 이어서 써.' }) : messages;
      const body = { model: m, messages: msgs, max_tokens: small ? 4096 : 16000, temperature: 0.6, stream: true };
      if (thinker) body.reasoning_effort = 'low';
      if (lightning) body.chat_template_kwargs = { enable_thinking: false };
      if (opts.onTry) opts.onTry(m, attempt);
      const tsig = AbortSignal.timeout(left);
      // 정체 감지: 첫 응답이 30초, 그 뒤 청크 사이가 25초 넘게 없으면 이 모델을 포기하고 다음 모델로
      const stall = new AbortController();
      let stallT = null;
      const arm = (ms) => { clearTimeout(stallT); stallT = setTimeout(() => stall.abort(), ms); };
      const sigs = [tsig, stall.signal]; if (opts.signal) sigs.push(opts.signal);
      const sig = AbortSignal.any(sigs);
      let r, t, out = null;
      const meta = {};
      arm(120000);
      let cur = '';
      try {
        r = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
          body: JSON.stringify(body),
          signal: sig,
        });
        if (r.status === 202) { clearTimeout(stallT); last = new Error('대기열(202) ' + m); break; }
        if (r.ok) out = await readStream(r, (d) => { cur = d.text; if (opts.onDelta) opts.onDelta(Object.assign({}, d, { text: full + d.text })); }, () => arm(90000), meta);
        else t = await r.text();
        clearTimeout(stallT);
      } catch (e) {
        clearTimeout(stallT);
        if (opts.signal && opts.signal.aborted) throw new Error('CANCELLED');
        // 쓰던 글이 있으면 버리지 않고 이어 쓴다
        if (cur) {
          full += full ? cur.replace(/^\s*```[^\n`]+\n/, '') : cur;
          if (deadline && deadline - Date.now() < 45000) throw Object.assign(new Error('DEADLINE'), { partial: full });
          if (++parts <= 10) { attempt = -1; continue; }
        }
        if (stall.signal.aborted) { last = new Error('응답 없음 ' + m); break; } // 멈춘 모델은 재시도 없이 다음 모델로
        last = e;
        await sleep(2500 * (attempt + 1));
        continue;
      }
      if (r.ok) {
        out = String(out || '').replace(/<think>[\s\S]*?<\/think>/g, '');
        if (full) out = out.replace(/^\s*```[^\n`]+\n/, '');
        full += out;
        if (out && meta.finish === 'length' && parts < 10) {
          if (deadline && deadline - Date.now() < 45000) throw Object.assign(new Error('DEADLINE'), { partial: full });
          parts++; attempt = -1; continue;
        }
        if (full.trim()) { if (info) info.model = m; return full.trim(); }
        last = new Error('빈 응답 ' + m);
        break; // 다음 모델로
      }
      if (r.status === 400 && !small) { small = true; attempt = -1; continue; }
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

// 팀 협업 도우미
function applyEdits(src,body){
  const pairs=[...body.matchAll(/^<{5,}[^\n]*\n([\s\S]*?)^={5,}[ \t]*\n([\s\S]*?)^>{5,}[^\n]*$/gm)];
  let out=src.replace(/\r/g,''), ok=0, bad=0;
  for(const m of pairs){
    const find=m[1].replace(/\n$/,''), put=m[2].replace(/\n$/,'');
    const parts=find.trim()?('\n'+out+'\n').split('\n'+find+'\n'):[];
    if(parts.length===2){ out=(parts[0]+'\n'+put+'\n'+parts[1]).slice(1,-1); ok++; continue; }
    /* 들여쓰기·줄끝 공백만 다른 경우 */
    const L=out.split('\n'), F=find.split('\n').map(x=>x.trim()), hit=[];
    for(let i=0;i+F.length<=L.length;i++) if(F.every((x,k)=>L[i+k].trim()===x)) hit.push(i);
    if(find.trim()&&hit.length===1){ L.splice(hit[0],F.length,...put.split('\n')); out=L.join('\n'); ok++; } else bad++;
  }
  return {content:out,ok,bad:pairs.length?bad:1};
}
function upsertLocal(list,f){ const i=list.findIndex(x=>x.name===f.name); if(i<0) list.push(f); else list[i]=f; }
export function parseFiles(text,base){
  const lines=String(text||'').replace(/\r/g,'').split('\n'), files=[], out=[];
  for(let i=0;i<lines.length;i++){
    const m=lines[i].match(/^\s*(`{3,})\s*(.*?)\s*$/);
    if(!m){ out.push(lines[i]); continue; }
    const close=new RegExp('^\\s*`{'+m[1].length+',}\\s*$'), body=[];
    let j=i+1; while(j<lines.length&&!close.test(lines[j])) body.push(lines[j++]);
    const info=m[2], content=body.join('\n');
    const ed=info.match(/^edit:\s*(.+)$/i);
    if(ed){
      const name=ed[1].trim(), prev=files.find(f=>f.name===name)||(base||[]).find(f=>f.name===name);
      const r=prev?applyEdits(prev.content,content):{ok:0,bad:1};
      if(r.ok){ upsertLocal(files,{name,content:r.content}); out.push('✂️ '+name+' '+r.ok+'곳 수정'); }
      if(r.bad) out.push('⚠️ '+name+' 수정 '+r.bad+'곳은 원본과 안 맞아 적용 못 했어. 다음엔 전체 파일을 출력해야 해.');
      i=j; continue;
    }
    const f=info.match(/^file:\s*(.+)$/i)||info.match(/([\w가-힣.\/-]+\.(?:html?|css|js|py|md|txt|json|csv|svg))$/i);
    let name=f?f[1].trim():'';
    if(!name&&/<!doctype html|<html[\s>]/i.test(content.slice(0,500))) name='index.html';
    if(name){ files.push({name,content,cut:j>=lines.length}); out.push('📎 파일 생성됨: '+name+(j>=lines.length?' (⚠️ 끝이 잘렸을 수 있어)':'')); }
    else out.push(...lines.slice(i,j+1));
    i=j;
  }
  let clean=out.join('\n');
  if(!files.some(f=>/\.html?$/i.test(f.name))){
    clean=clean.replace(/<!doctype html[\s\S]*<\/html>/i,c=>{ files.push({name:'index.html',content:c}); return '📎 파일 생성됨: index.html'; });
  }
  return {clean,files};
}
export function upsertFile(list,f){ const i=list.findIndex(x=>x.name===f.name); if(i<0) list.push(f); else list[i]=f; }
export function splitHandoff(text){
  const p=String(text||'').split(/\n\s*#{1,4}\s*인수인계[^\n]*\n/);
  if(p.length<2) return {body:String(text||''),handoff:''};
  const handoff=p.pop().trim(); return {body:p.join('\n').trim(),handoff};
}
export function teamInput(mission,pt,results,files,next){
  let s='[미션]\n'+mission+'\n\n[기획자가 너에게 맡긴 일]\n'+(pt.prompt||pt.task||'역할대로');
  if(pt.files&&pt.files.length) s+='\n꼭 만들 파일: '+pt.files.join(', ');
  const last=results[results.length-1];
  if(last) s+='\n\n[📨 '+last.name+'이(가) 너에게 넘긴 것 - 반드시 이걸 토대로 작업해]\n'+(last.handoff||last.out.slice(0,3000));
  if(results.length) s+='\n\n[앞 팀원들 작업 결과]\n'+results.map(r=>'## '+r.name+'\n'+r.out.slice(0,6000)).join('\n\n');
  if(files.length) s+='\n\n[현재 파일 - 고칠 땐 전체를 다시 쓰지 말고 바뀌는 부분만 아래 [수정 형식]으로]\n'+files.map(f=>'```file:'+f.name+'\n'+f.content+'\n```').join('\n\n');
  s+='\n\n[규칙]\n- 앞에서 이미 한 건 반복하지 말고 이어서 발전시켜.\n- 파일이 필요하면 아래 형식으로, "..."나 "생략" 없이 전체를 출력해.\n```file:index.html\n파일 전체 내용\n```';
  if(files.length) s+='\n- [수정 형식] SEARCH에는 원본에 딱 한 번 나오는 줄들을 글자 그대로 복사해. 여러 곳이면 블록 안에 반복해.\n```edit:파일명\n<<<<<<< SEARCH\n원래 코드\n=======\n새 코드\n>>>>>>> REPLACE\n```';
  s+='\n- 답 맨 끝에 반드시 "### 인수인계" 제목을 쓰고, '+(next?next+'에게':'마지막 정리 담당에게')+' 넘길 핵심 정보와 다음에 할 일을 5줄 이내로 적어.';
  return s;
}
export function wantsHtml(m){ return /html|웹\s*(페이지|사이트|앱|게임)|홈페이지|랜딩/i.test(m); }
export const HTML_ASK='미션에 필요한 HTML 파일이 아직 없어. 위 자료를 토대로 CSS와 JS까지 한 파일에 넣은 완성본을 만들어. 설명 없이 ```file:index.html 블록 하나만 출력해.';
export function finalInput(mission,results,files){
  return '[미션]\n'+mission+'\n\n[팀 결과]\n'+results.map(r=>'## '+r.name+'\n'+r.out.slice(0,6000)).join('\n\n')+(files.length?'\n\n[완성된 파일] '+files.map(f=>f.name).join(', ')+'\n파일 코드는 다시 쓰지 말고, 무엇을 만들었고 어떻게 쓰는지만 짧게 정리해.':'\n\n위 결과를 하나의 최종 결과물로 정리해.');
}
