import { waitUntil } from '@vercel/functions';
import { cors, redis, getJob, saveJob, scrub, llm, trigger, normModel, parseFiles, upsertFile, splitHandoff, teamInput, wantsHtml, HTML_ASK, finalInput } from './_lib.js';

export const maxDuration = 300;

function parsePlan(text, names) {
  try {
    const m = String(text).match(/\{[\s\S]*\}/);
    if (!m) return null;
    const j = JSON.parse(m[0]);
    if (!Array.isArray(j.tasks)) return null;
    const tasks = j.tasks
      .filter((t) => t && names.includes(t.agent))
      .map((t) => ({
        agent: t.agent, task: String(t.task || ''), how: String(t.how || t.method || ''),
        need: String(t.need || ''), persona: String(t.persona || '').slice(0, 400), prompt: String(t.prompt || '').slice(0, 4000), files: Array.isArray(t.files) ? t.files : [],
      }));
    if (!tasks.length) return null;
    return { tasks, skip: Array.isArray(j.skip) ? j.skip : [], reason: String(j.reason || '') };
  } catch (e) { return null; }
}

function planText(plan) {
  let t = '📌 기획자 지시\n';
  if (plan.reason) t += '판단: ' + plan.reason + '\n\n';
  plan.tasks.forEach((x, i) => {
    t += (i + 1) + '. ' + x.agent + ' → ' + (x.task || '(지시문 참고)') + '\n';
    if (x.persona) t += '   역할: ' + x.persona + '\n';
    if (x.prompt) t += '   프롬프트: ' + x.prompt.slice(0, 300) + (x.prompt.length > 300 ? '…' : '') + '\n';
    if (x.need) t += '   필요한 것: ' + x.need + '\n';
    if (x.files && x.files.length) t += '   📁 만들 파일: ' + x.files.join(', ') + '\n';
  });
  if (plan.skip.length) t += '\n⏭️ 안 부름: ' + plan.skip.join(', ') + ' (필요 없어서 제외)';
  return t;
}

const MAX_CYCLE = 50;
function cycleTask(n, fix) {
  return fix
    ? { prompt: '사이클 ' + n + ' 수정: 검토자가 넘긴 버그를 전부 고쳐. 멀쩡한 기능은 지우지 마. 파일은 바뀌는 부분만 [수정 형식]으로 출력하고, 뭘 고쳤는지 짧게 적어.' }
    : { prompt: '사이클 ' + n + ' 검토: 현재 파일과 결과에서 실제 버그와 오류를 찾아 원인과 고칠 방법을 목록으로 적어. 이미 고친 건 반복하지 마. 버그가 없으면 가장 필요한 개선 1~3개를 골라. 코드 파일 전체는 출력하지 마.' };
}

const sys = (a, persona) => ({ role: 'system', content: '너는 ' + a.name + '야. 역할: ' + (persona || a.role || '팀원') });

// 한 번에 한 단계만 한다. 상태는 job에 쌓이고 호출 뒤에 저장된다.
async function step(job, ctx) {
  const deadline = ctx.deadline;
  const agents = job.agents;
  const planner = agents.find((a) => a.name === '기획자') || agents[0];
  const sum = agents.find((a) => a.name === '요약가') || agents[agents.length - 1];
  const members = agents.filter((a) => a.name !== '기획자' && a.name !== '요약가');
  const ev = (o) => job.events.push(Object.assign({ at: Date.now() }, o));
  // 실시간 중계: 답이 써지는 동안 live 에 글을 올리고, 끝나면 지운다
  const callLive = async (a, messages, info, mask) => {
    ctx.liveSet(a.name, a.color, { text: '', n: 0, think: false, mask: !!mask, start: true });
    try {
      const out = await llm(a.model, a.key, messages, deadline, info, {
        signal: ctx.signal, models: job.models, resume: (job.partial || {})[a.name],
        onTry: (m) => ctx.liveSet(a.name, a.color, { model: m.split('/').pop(), text: '', n: 0, think: false, start: true }),
        onDelta: (d) => ctx.liveSet(a.name, a.color, { text: mask ? '' : d.text.slice(-3000), n: d.text.length, think: d.think && !d.text, tc: d.thinkChars, start: false }),
      });
      if (job.partial) delete job.partial[a.name];
      return out;
    } catch (e) {
      // 시간 제한에 걸리면 쓴 데까지 저장해 두고 다음 실행에서 이어 쓴다
      if (e.partial) (job.partial = job.partial || {})[a.name] = e.partial;
      throw e;
    } finally { await ctx.liveDel(a.name); }
  };

  if (job.phase === 'plan') {
    const prompt =
      '너는 팀장(기획자)이야. 사용자는 미션만 줬고, 팀원에게 줄 프롬프트는 네가 직접 써야 해. 팀원 중 꼭 필요한 사람만 골라서 각자에게 줄 프롬프트를 작성해. 필요 없는 사람은 절대 부르지 마.\n' +
      '팀원 목록(이름과 참고용 기본 역할. 기본 역할은 힌트일 뿐이고 이번 미션에 맞게 네가 다시 정해도 돼): ' + members.map((a) => a.name + (a.role ? '(' + a.role + ')' : '')).join(', ') + '\n' +
      '미션: ' + job.mission + '\n' +
      (job.mode === 'par'
        ? '진행 방식: 팀원들이 동시에 각자 따로 일해서 서로의 결과를 못 봐. 그러니까 각 프롬프트는 그 자체로 완결돼야 하고(필요한 배경·범위·형식을 전부 적어), 서로 일이 겹치거나 앞 사람 결과에 의존하지 않게 나눠.\n'
        : '진행 방식: 팀원이 배정 순서대로 일하고 앞 사람 결과를 볼 수 있어. 의존 관계가 있으면 순서를 그렇게 배치해.\n') +
      '각 팀원의 "prompt"에는 그 팀원에게 바로 줄 지시문을 써: 무엇을 할지, 어떻게 할지(조사면 어디서 뭘 찾을지, 작성이면 구조, 코드면 파일 구성), 결과물 형식과 분량, 지켜야 할 조건. 구체적이고 실행 가능하게.\n' +
      '파일(HTML, 코드 등)을 만드는 미션이면 개발자를 반드시 넣고 files에 파일명을 적어. 앞사람 결과가 다음 사람의 재료가 되게 순서를 정해.\n' +
      '반드시 아래 JSON만 출력해. 설명 문장, 마크다운, 코드블록 금지. JSON만.\n' +
      '{"reason":"왜 이 사람들만 골랐는지 한 줄","tasks":[{"agent":"팀원 이름(정확히)","persona":"이번 미션에서 이 팀원이 맡을 역할 한두 문장(시스템 프롬프트로 쓰임)","task":"한 줄 요약","prompt":"이 팀원에게 줄 상세 지시문","need":"앞 사람 결과 중 받아야 할 것. 없으면 빈 문자열","files":["만들 파일명. 없으면 빈 배열"]}],"skip":["안 부를 팀원 이름"]}';
    let plan = null;
    try {
      const raw = await callLive(planner, [sys(planner), { role: 'user', content: prompt }], null, true);
      plan = parsePlan(raw, members.map((a) => a.name));
      if (!plan) ev({ type: 'agent', name: planner.name, color: planner.color, text: '기획자 배정 파싱 실패 → 전원 기본 순서로 진행' });
    } catch (e) {
      if (e.message === 'DEADLINE' || e.message === 'CANCELLED') throw e;
      ev({ type: 'agent', name: planner.name, color: planner.color, text: '기획자 배정 실패: ' + e.message + ' → 전원 기본 순서로 진행' });
    }
    const tasks = plan ? plan.tasks : members.map((a) => ({ agent: a.name, task: a.role, how: '역할대로', need: '', files: [] }));
    if (plan) ev({ type: 'plan', name: planner.name, color: planner.color, text: planText(plan), active: tasks.map((t) => t.agent) });
    job.planTasks = tasks; job.total = tasks.length + 1; job.phase = 'tasks'; job.idx = 0; job.done = 0;
    return;
  }

    // 한 팀원의 일 하나를 실행 (job은 건드리지 않음)
    const runTask = async (pt, results, files, next) => {
      const a = agents.find((x) => x.name === pt.agent);
      if (!a) return null;
      try {
        const info = {};
        const raw = await callLive(a, [sys(a, pt.persona), { role: 'user', content: teamInput(job.mission, pt, results, files, next) }], info);
        const sp = splitHandoff(raw);
        const pf = parseFiles(sp.body, files);
        const note = info.model && info.model !== normModel(a.model) ? '(⚠️ ' + a.model + ' 대신 ' + info.model + ' 가 답함)\n' : '';
        return { a, pf, out: pf.clean, handoff: sp.handoff, text: note + pf.clean };
      } catch (e) {
        if (e.message === 'DEADLINE' || e.message === 'CANCELLED') throw e;
        return { a, pf: { files: [] }, out: '실패: ' + e.message, handoff: '', text: '❌ ' + e.message };
      }
    };
    const record = (o, next) => {
      ev({ type: 'agent', name: o.a.name, color: o.a.color, text: o.text, files: o.pf.files });
      if (next && o.handoff) ev({ type: 'handoff', name: o.a.name, color: o.a.color, to: next, text: o.handoff });
      o.pf.files.forEach((f) => { if (!f.cut || !job.files.some((x) => x.name === f.name)) upsertFile(job.files, f); });
      job.results.push({ name: o.a.name, out: o.out, handoff: o.handoff });
    };

  if (job.phase === 'tasks') {
    if (job.idx >= job.planTasks.length) { job.phase = job.loop ? 'cycle' : 'final'; return; }

    if (job.mode === 'par') {
      const rest = job.planTasks.filter((t) => !t.done);
      const settled = await Promise.allSettled(rest.map(async (pt) => {
        const o = await runTask(pt, [], [], null);
        if (o) record(o, null);
        pt.done = true; job.done = job.planTasks.filter((t) => t.done).length;
        await saveJob(job);
      }));
      const failed = settled.find((x) => x.status === 'rejected');
      if (failed) throw failed.reason;
      job.idx = job.planTasks.length;
      return;
    }

    // 릴레이: 앞 사람이 넘긴 정보와 파일을 받아서 작업
    const pt = job.planTasks[job.idx];
    const nx = job.planTasks[job.idx + 1];
    const next = nx ? nx.agent : null;
    const o = await runTask(pt, job.results, job.files, next);
    if (o) record(o, next || sum.name);
    pt.done = true;
    job.idx++; job.done = job.idx;
    return;
  }

  if (job.phase === 'cycle') {
    // 정지는 사이클 사이(검토 시작 전)에서만 확인해서 돌던 사이클은 끝까지 돈다
    if (!job.fix) {
      const stop = await redis(['EXISTS', 'stop:' + job.id]);
      if (stop || job.cycle >= MAX_CYCLE || job.fails >= 3) {
        ev({ type: 'agent', name: '서버', color: '#38bdf8', text: stop ? '⏸ 사이클 정지 → 최종 결산' : job.fails >= 3 ? '⚠️ 3번 연속 실패해서 결산으로 넘어가' : '⚠️ ' + MAX_CYCLE + '사이클 도달 → 최종 결산' });
        job.phase = 'final'; return;
      }
      job.cycle++;
    }
    const reviewer = agents.find((a) => a.name === '검토자') || members[0] || sum;
    const fixer = agents.find((a) => a.name === '개발자') || members[0] || sum;
    const a = job.fix ? fixer : reviewer, other = job.fix ? reviewer : fixer;
    const task = Object.assign({ agent: a.name }, cycleTask(job.cycle, job.fix));
    // 앱에서 돌려 본 실행 에러가 있으면 검토자에게 알려준다
    if (!job.fix) {
      const errs = await redis(['GET', 'err:' + job.id]);
      if (errs) task.prompt += '\n\n[실제로 실행해 보니 난 에러 - 이것부터 분석해]\n' + errs;
    }
    const o = await runTask(task, job.results.slice(-4), job.files, other.name);
    o.text = '🔁 사이클 ' + job.cycle + (job.fix ? ' · 수정' : ' · 버그 찾기') + '\n' + o.text;
    record(o, other.name);
    job.results = job.results.slice(-6);
    job.fails = o.out.startsWith('실패:') ? job.fails + 1 : 0;
    job.fix = !job.fix;
    // 오래된 기록은 줄여서 저장 용량이 계속 늘지 않게
    job.events.slice(0, -12).forEach((e, i) => {
      if (e.text && e.text.length > 600) e.text = e.text.slice(0, 600) + '…';
      if (e.files) e.files = e.files.filter((f) => !job.events.slice(i + 1).some((x) => (x.files || []).some((g) => g.name === f.name)));
    });
    return;
  }

  if (job.phase === 'final') {
    if (wantsHtml(job.mission) && !job.files.some((f) => /\.html?$/i.test(f.name))) {
      const dev = agents.find((a) => a.name === '개발자') || sum;
      try {
        const raw = await callLive(dev, [sys(dev), { role: 'user', content: finalInput(job.mission, job.results, []) + '\n\n' + HTML_ASK }]);
        const pf = parseFiles(raw);
        pf.files.forEach((f) => upsertFile(job.files, f));
        ev({ type: 'agent', name: dev.name, color: dev.color, text: pf.clean, files: pf.files });
      } catch (e) {
        if (e.message === 'DEADLINE' || e.message === 'CANCELLED') throw e;
        ev({ type: 'error', name: dev.name, color: dev.color, text: '❌ HTML 생성 실패: ' + e.message });
      }
    }
    try {
      const out = await callLive(sum, [sys(sum), { role: 'user', content: finalInput(job.mission, job.results, job.files) }]);
      ev({ type: 'final', name: sum.name, color: sum.color, text: out });
    } catch (e) {
      if (e.message === 'DEADLINE' || e.message === 'CANCELLED') throw e;
      ev({ type: 'error', name: sum.name, color: sum.color, text: '❌ 최종 정리 실패: ' + e.message });
    }
    job.done = job.total; job.phase = 'done'; job.status = 'done'; scrub(job);
    return;
  }
  job.status = 'done'; scrub(job);
}

// 글이 늘고 있으면 몇 번이든 계속, 5번 연속 진전이 없을 때만 포기
function keepGoing(job) {
  const size = Object.values(job.partial || {}).join('').length;
  job.late = size > (job.size || 0) ? 0 : (job.late || 0) + 1;
  job.size = size;
  return job.late < 5;
}

async function work(host, id, token) {
  const t0 = Date.now();
  const deadline = t0 + 270000;
  const ac = new AbortController();
  const live = {};
  let lastFlush = 0, flushing = false, dirty = false;
  const flush = async (force) => {
    if (flushing) { dirty = true; return; }
    if (!force && Date.now() - lastFlush < 900) { dirty = true; return; }
    flushing = true; dirty = false; lastFlush = Date.now();
    try {
      const arr = Object.values(live);
      if (arr.length) await redis(['SET', 'live:' + id, JSON.stringify(arr), 'EX', '900']);
      else await redis(['DEL', 'live:' + id]);
    } catch (e) {}
    flushing = false;
  };
  const ctx = {
    deadline, signal: ac.signal,
    liveSet: (name, color, o) => { live[name] = Object.assign(live[name] || { name, color }, o); flush(false); },
    liveDel: async (name) => { delete live[name]; await flush(true); },
  };
  // 중단 감시 + 밀린 실시간 글 내보내기
  const timer = setInterval(async () => {
    try { if (await redis(['EXISTS', 'cancel:' + id])) ac.abort(); } catch (e) {}
    if (dirty) flush(false);
  }, 1200);

  let job = null;
  try {
    job = await getJob(id);
    if (job && job.status === 'running') {
      while (job.status === 'running' && Date.now() - t0 < 150000) {
        if (await redis(['EXISTS', 'cancel:' + id])) throw new Error('CANCELLED');
        await step(job, ctx);
        job.late = 0; job.size = 0;
        await saveJob(job);
      }
    }
  } catch (e) {
    if (job && e.message === 'CANCELLED') {
      job.status = 'cancelled';
      job.events.push({ at: Date.now(), type: 'error', name: '서버', color: '#f87171', text: '⏹ 사용자가 중단했어' });
      scrub(job);
      try { await saveJob(job); } catch (e2) {}
    } else if (job && e.message === 'DEADLINE' && keepGoing(job)) {
      try { await saveJob(job); } catch (e2) {}
    } else if (job) {
      job.status = 'error'; job.error = e.message === 'DEADLINE' ? '모델이 계속 답을 안 줘. 다른 모델로 바꿔줘' : e.message;
      job.events.push({ at: Date.now(), type: 'error', name: '서버', color: '#f87171', text: '❌ ' + job.error });
      scrub(job);
      try { await saveJob(job); } catch (e2) {}
    }
  }
  clearInterval(timer);
  Object.keys(live).forEach((k) => delete live[k]);
  await flush(true);
  try { await redis(['DEL', 'lock:' + id]); } catch (e) {}
  if (job && job.status === 'running') {
    try { await trigger(host, id, token); } catch (e) {}
  }
}

export default async function handler(req, res) {
  if (cors(req, res)) return;
  try {
    const id = String(req.query.id || '');
    const job = await getJob(id);
    if (!job || req.headers['x-token'] !== job.token) return res.status(403).json({ error: 'forbidden' });
    if (job.status !== 'running') return res.status(200).json({ ok: true, status: job.status });
    const got = await redis(['SET', 'lock:' + id, '1', 'NX', 'EX', '295']);
    if (got !== 'OK') return res.status(200).json({ ok: true, locked: true });
    waitUntil(work(req.headers.host, id, job.token));
    return res.status(202).json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
