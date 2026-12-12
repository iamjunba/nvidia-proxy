import { waitUntil } from '@vercel/functions';
import { cors, redis, getJob, saveJob, scrub, llm, trigger } from './_lib.js';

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
        need: String(t.need || ''), files: Array.isArray(t.files) ? t.files : [],
      }));
    if (!tasks.length) return null;
    return { tasks, skip: Array.isArray(j.skip) ? j.skip : [], reason: String(j.reason || '') };
  } catch (e) { return null; }
}

function planText(plan) {
  let t = '📌 기획자 지시\n';
  if (plan.reason) t += '판단: ' + plan.reason + '\n\n';
  plan.tasks.forEach((x, i) => {
    t += (i + 1) + '. ' + x.agent + ' → ' + x.task + '\n   어떻게: ' + (x.how || '역할대로') + '\n';
    if (x.need) t += '   필요한 것: ' + x.need + '\n';
    if (x.files && x.files.length) t += '   📁 만들 파일: ' + x.files.join(', ') + '\n';
  });
  if (plan.skip.length) t += '\n⏭️ 안 부름: ' + plan.skip.join(', ') + ' (필요 없어서 제외)';
  return t;
}

function parseFiles(text) {
  const files = [];
  let clean = String(text || '');
  clean = clean.replace(/```file:([^\n`]+)\n([\s\S]*?)```/g, (m, name, content) => {
    files.push({ name: name.trim(), content: content.replace(/\n$/, '') });
    return '📎 파일 생성됨: ' + name.trim();
  });
  clean = clean.replace(/```([^\n]*\.(html|css|js|py|md|txt|json|csv))\n([\s\S]*?)```/g, (m, fn, ext, content) => {
    files.push({ name: fn.trim(), content: content.replace(/\n$/, '') });
    return '📎 파일 생성됨: ' + fn.trim();
  });
  return { clean, files };
}

const sys = (a) => ({ role: 'system', content: '너는 ' + a.name + '야. 역할: ' + a.role });

// 한 번에 한 단계만 한다. 상태는 job에 쌓이고 호출 뒤에 저장된다.
async function step(job, deadline) {
  const agents = job.agents;
  const planner = agents.find((a) => a.name === '기획자') || agents[0];
  const sum = agents.find((a) => a.name === '요약가') || agents[agents.length - 1];
  const members = agents.filter((a) => a.name !== '기획자' && a.name !== '요약가');
  const ev = (o) => job.events.push(Object.assign({ at: Date.now() }, o));

  if (job.phase === 'plan') {
    const prompt =
      '너는 팀장이야. 아래 미션을 보고, 팀원 중 꼭 필요한 사람만 골라서 일을 배정해. 필요 없는 사람은 절대 부르지 마.\n' +
      '팀원: ' + members.map((a) => a.name + '(' + a.role + ')').join(', ') + '\n' +
      '미션: ' + job.mission + '\n' +
      '반드시 아래 JSON만 출력해. 설명 문장, 마크다운, 코드블록 금지. JSON만.\n' +
      '{"reason":"왜 이 사람들만 골랐는지 한 줄","tasks":[{"agent":"팀원 이름(정확히)","task":"이 사람이 할 구체적인 일. 뭘 조사/기록/작성할지 명확히","how":"어떻게 할지. 조사면 어디서 뭘 찾을지, 기록이면 어떤 형식으로, 작성이면 어떤 구조로","need":"앞 사람 결과 중 뭘 받아야 하는지. 없으면 빈 문자열"}],"skip":["안 부를 팀원 이름"]}';
    let plan = null;
    try {
      const raw = await llm(planner.model, planner.key, [sys(planner), { role: 'user', content: prompt }], deadline);
      plan = parsePlan(raw, members.map((a) => a.name));
      if (!plan) ev({ type: 'agent', name: planner.name, color: planner.color, text: '기획자 배정 파싱 실패 → 전원 기본 순서로 진행' });
    } catch (e) {
      if (e.message === 'DEADLINE') throw e;
      ev({ type: 'agent', name: planner.name, color: planner.color, text: '기획자 배정 실패: ' + e.message + ' → 전원 기본 순서로 진행' });
    }
    const tasks = plan ? plan.tasks : members.map((a) => ({ agent: a.name, task: a.role, how: '역할대로', need: '', files: [] }));
    if (plan) ev({ type: 'plan', name: planner.name, color: planner.color, text: planText(plan), active: tasks.map((t) => t.agent) });
    job.planTasks = tasks; job.total = tasks.length + 1; job.phase = 'tasks'; job.idx = 0; job.done = 0;
    return;
  }

  if (job.phase === 'tasks') {
    if (job.idx >= job.planTasks.length) { job.phase = 'final'; return; }

    // 한 팀원의 일 하나를 실행해서 { a, ok, ev, out } 로 돌려준다 (job은 건드리지 않음)
    const runTask = async (pt, context) => {
      const a = agents.find((x) => x.name === pt.agent);
      if (!a) return null;
      const fileAsk = pt.files && pt.files.length ? '\n- 꼭 만들어야 할 파일: ' + pt.files.join(', ') : '';
      const instruction =
        '미션: ' + job.mission + '\n\n[기획자 지시]\n- 너에게 맡긴 일: ' + pt.task +
        '\n- 어떻게 할지: ' + (pt.how || '역할대로') + '\n- 필요한 앞 결과: ' + (pt.need || '없음') + fileAsk +
        '\n\n[지금까지 팀 결과]\n' + context +
        '\n\n위 지시대로만 해. 다른 팀원 일은 하지 마.\n\n[파일 만드는 법 - 파일이 필요할 때만]\n파일 내용은 반드시 아래 형식으로 출력해. 설명이랑 섞지 마.\n```file:파일명\n파일 전체 내용\n```';
      try {
        const info = {};
        const raw = await llm(a.model, a.key, [sys(a), { role: 'user', content: instruction }], deadline, info);
        const pf = parseFiles(raw);
        const note = info.model && info.model !== a.model ? '(⚠️ ' + a.model + ' 안 돼서 ' + info.model + ' 로 대신 답함)\n' : '';
        return { a, ev: { type: 'agent', name: a.name, color: a.color, text: note + pf.clean, files: pf.files }, out: pf.clean };
      } catch (e) {
        if (e.message === 'DEADLINE') throw e;
        return { a, ev: { type: 'agent', name: a.name, color: a.color, text: '❌ ' + e.message }, out: '실패: ' + e.message };
      }
    };

    if (job.mode === 'par') {
      // 병렬: 배정된 팀원 전원을 동시에 돌린다 (결과는 기획자가 정한 순서대로 기록)
      const rest = job.planTasks.slice(job.idx);
      const outs = await Promise.all(rest.map((pt) => runTask(pt, job.context)));
      outs.forEach((o) => {
        if (!o) return;
        ev(o.ev);
        job.results.push({ name: o.a.name, out: o.out });
      });
      job.idx = job.planTasks.length; job.done = job.idx;
      return;
    }

    // 순차: 앞 사람 결과를 다음 사람에게 넘긴다
    const o = await runTask(job.planTasks[job.idx], job.context);
    if (o) {
      ev(o.ev);
      job.results.push({ name: o.a.name, out: o.out });
      job.context += '\n\n[' + o.a.name + ' 결과]\n' + o.out;
    }
    job.idx++; job.done = job.idx;
    return;
  }

  if (job.phase === 'final') {
    try {
      const out = await llm(sum.model, sum.key, [sys(sum), { role: 'user', content: job.context + '\n\n[각 결과]\n' + job.results.map((r) => r.name + ': ' + r.out).join('\n\n') }], deadline);
      ev({ type: 'final', name: sum.name, color: sum.color, text: out });
    } catch (e) {
      if (e.message === 'DEADLINE') throw e;
      ev({ type: 'error', name: sum.name, color: sum.color, text: '❌ 최종 정리 실패: ' + e.message });
    }
    job.done = job.total; job.phase = 'done'; job.status = 'done'; scrub(job);
    return;
  }
  job.status = 'done'; scrub(job);
}

async function work(host, id, token) {
  const t0 = Date.now();
  const deadline = t0 + 270000;
  let job = null;
  try {
    job = await getJob(id);
    if (job && job.status === 'running') {
      while (job.status === 'running' && Date.now() - t0 < 150000) {
        if (await redis(['EXISTS', 'cancel:' + id])) {
          job.status = 'cancelled';
          job.events.push({ at: Date.now(), type: 'error', name: '서버', color: '#f87171', text: '⏹ 사용자가 중단했어' });
          scrub(job); await saveJob(job); break;
        }
        await step(job, deadline);
        await saveJob(job);
      }
    }
  } catch (e) {
    if (job && e.message !== 'DEADLINE') {
      job.status = 'error'; job.error = e.message;
      job.events.push({ at: Date.now(), type: 'error', name: '서버', color: '#f87171', text: '❌ ' + e.message });
      scrub(job);
      try { await saveJob(job); } catch (e2) {}
    }
  }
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
