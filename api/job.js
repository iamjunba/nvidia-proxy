import { waitUntil } from '@vercel/functions';
import { cors, redis, getJob, saveJob, scrub, trigger } from './_lib.js';

export default async function handler(req, res) {
  if (cors(req, res)) return;
  try {
    const id = String(req.query.id || '');

    // 서버 모드 준비 상태 확인
    if (id === 'health') {
      try { await redis(['PING']); return res.status(200).json({ ok: true, redis: true, ver: 5 }); }
      catch (e) { return res.status(200).json({ ok: true, redis: false, ver: 5, error: e.message }); }
    }

    if (!/^[a-f0-9]{32}$/.test(id)) return res.status(404).json({ error: 'not found' });
    const [jv, lv] = await redis(['MGET', 'job:' + id, 'live:' + id]);
    const job = jv ? JSON.parse(jv) : null;
    if (!job) return res.status(404).json({ error: 'not found' });
    let live = [];
    if (job.status === 'running' && lv) { try { live = JSON.parse(lv); } catch (e) {} }

    // 중단
    if (req.method === 'POST') {
      if (job.status === 'running') {
        await redis(['SET', 'cancel:' + id, '1', 'EX', '3600']);
        const locked = await redis(['EXISTS', 'lock:' + id]);
        if (!locked) {
          job.status = 'cancelled';
          job.events.push({ at: Date.now(), type: 'error', name: '서버', color: '#f87171', text: '⏹ 사용자가 중단했어' });
          scrub(job);
          await saveJob(job);
        }
      }
      return res.status(200).json({ ok: true });
    }

    // 워치독: 서버 작업이 죽었으면 폴링할 때 다시 깨운다
    if (job.status === 'running' && Date.now() - (job.updated || job.created) > 330000) {
      waitUntil(trigger(req.headers.host, id, job.token));
    }

    const from = Math.max(0, parseInt(req.query.from || '0', 10) || 0);
    return res.status(200).json({
      status: job.status, phase: job.phase, done: job.done || 0, total: job.total || 0,
      error: job.error || '', count: job.events.length, events: job.events.slice(from), live,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
