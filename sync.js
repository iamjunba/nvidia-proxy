// 로그인 + 기기 간 동기화. 서버에는 암호화된 데이터만 저장된다
import { createHash } from 'node:crypto';
import { redis } from './_lib.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const fail = (code, error) => res.status(code).json({ error });
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const id = String(b.id || '').trim().toLowerCase();
    if (!/^[a-z0-9_.-]{3,32}$/.test(id) || !/^[0-9a-f]{64}$/.test(b.auth || '')) return fail(400, '아이디는 영문·숫자 3~32자야');
    const key = 'user:' + id;

    if (Number(await redis(['GET', 'fail:' + id])) >= 10) return fail(429, '비번을 너무 많이 틀렸어. 15분 뒤에 해줘');

    if (b.action === 'register') {
      // 기본은 계정 1개만 (남이 내 서버에 가입하지 못하게). 더 만들려면 환경변수 ALLOW_SIGNUP=1
      if (!process.env.ALLOW_SIGNUP) {
        await redis(['SET', 'owner', id, 'NX']);
        if ((await redis(['GET', 'owner'])) !== id) return fail(403, '이미 주인 계정이 있어. 그 아이디로 로그인해');
      }
      const ok = await redis(['SET', key, JSON.stringify({ hash: sha(b.auth), rev: 0, data: '' }), 'NX']);
      return ok ? res.status(200).json({ rev: 0, data: '' }) : fail(409, '이미 있는 아이디야. 로그인해');
    }

    const user = JSON.parse((await redis(['GET', key])) || 'null');
    if (!user || user.hash !== sha(b.auth)) {
      await redis(['INCR', 'fail:' + id]);
      await redis(['EXPIRE', 'fail:' + id, '900']);
      return fail(401, '아이디나 비번이 틀렸어');
    }

    if (b.action === 'load') {
      if (b.rev === user.rev) return res.status(200).json({ rev: user.rev, same: true });
      return res.status(200).json({ rev: user.rev, data: user.data });
    }
    if (b.action === 'save') {
      if (b.rev !== user.rev) return res.status(409).json({ rev: user.rev, data: user.data });
      const next = { hash: user.hash, rev: user.rev + 1, data: String(b.data || '') };
      await redis(['SET', key, JSON.stringify(next)]);
      return res.status(200).json({ rev: next.rev });
    }
    return fail(400, '알 수 없는 요청');
  } catch (e) {
    return fail(500, e.message);
  }
}
