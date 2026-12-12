import { waitUntil } from '@vercel/functions';
import { randomUUID } from 'node:crypto';
import { cors, saveJob, trigger } from './_lib.js';

export const maxDuration = 60;

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const b = req.body || {};
    const mission = String(b.mission || '').slice(0, 6000);
    const agents = Array.isArray(b.agents) ? b.agents.slice(0, 12) : [];
    if (!mission || !agents.length) return res.status(400).json({ error: 'mission/agents 필요' });
    if (agents.some((a) => !a || !a.key)) return res.status(400).json({ error: 'API 키가 없는 에이전트가 있어' });

    const id = randomUUID().replace(/-/g, '');
    const token = randomUUID().replace(/-/g, '');
    const job = {
      id, token, mission,
      models: Array.isArray(b.models) ? b.models.slice(0, 20).map(String) : [],
      loop: !!b.loop, cycle: 0, fix: false, fails: 0,
      results: b.prev ? [{ name: '이전 작업', out: String(b.prev).slice(0, 6000), handoff: String(b.prev).slice(0, 3000) }] : [],
      files: Array.isArray(b.files) ? b.files.slice(0, 10).map((f) => ({ name: String(f.name), content: String(f.content) })) : [],
      mode: b.mode === 'par' ? 'par' : 'seq',
      agents: agents.map((a) => ({
        name: String(a.name || '').slice(0, 40),
        role: String(a.role || '').slice(0, 500),
        model: String(a.model || ''),
        color: String(a.color || '#a78bfa').slice(0, 20),
        key: String(a.key),
      })),
      phase: 'plan', idx: 0, planTasks: [], total: 0, done: 0,
      context: '미션: ' + mission, results: [], events: [],
      status: 'running', created: Date.now(),
    };
    await saveJob(job);
    waitUntil(trigger(req.headers.host, id, token));
    return res.status(200).json({ id, follow: true });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
