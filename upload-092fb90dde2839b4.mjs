#!/usr/bin/env node
// ドライブにある提出を YouTube へ送るジョブ。
//  ・1本：ドライブのファイルを、そのまま YouTube へ送る（再エンコードなし・ディスクに置かない）
//  ・複数本：ffmpeg で1本にして YouTube へ送る（形式がそろっていれば再エンコードなし）
// ふだんは作業用ドライブの一時置き場から読むだけ。運営が「ドライブにも残す」設定にしたときだけ、
// つないだ1本をアプリが作った送り先へ送る（このジョブはドライブの許可を持たない）。
// GitHub Actions でも、運営のPCでも同じように動く（Node 18以上と ffmpeg が必要。追加のライブラリは不要）。
//
//   APP_URL=https://league-upload.xxx.workers.dev RUNNER_SECRET=... node merge.mjs <submission_id>
//
// ログにはチーム名・試合名・ファイル名・リンク・ドライブのID・メールアドレス・トークンを出さない（公開リポジトリで使う前提）。
// チーム名やファイル名はアプリから受け取らない。失敗の詳しい理由はアプリにだけ送る。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';

const APP = (process.env.APP_URL || '').replace(/\/$/, '');
const SECRET = process.env.RUNNER_SECRET || '';
const SID = process.argv[2] || process.env.SUBMISSION_ID;
const CHUNK = 64 * 1024 * 1024;
const started = Date.now();
// 公開リポジトリの作業記録（ログ）に出してよいのは、提出番号・本数・秒数・進み具合・画質だけ。
// URL・ドライブのファイルID・メールアドレス・トークンらしい長い文字列は、出す前に伏せる
function scrub(x) {
  return String(x ?? '')
    .replace(/https?:\/\/[^\s'"）)]+/g, '(URL)')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '(メール)')
    .replace(/\b(ya29\.|1\/\/)[\w.-]+/g, '(トークン)')
    .replace(/[A-Za-z0-9_-]{25,}/g, '(ID)')
    .slice(0, 300);
}
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a.map(scrub));
const logErr = (...a) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a.map(scrub));
if (!APP || !SECRET || !SID) { logErr('APP_URL, RUNNER_SECRET と提出番号が必要です'); process.exit(2); }
if (!/^S[A-Za-z0-9_-]{6,24}$/.test(SID)) { logErr('提出番号の形が違います'); process.exit(2); }

async function call(method, p, body) {
  const t = String(Math.floor(Date.now() / 1000));
  const b = body === undefined ? '' : JSON.stringify(body);
  const url = new URL(APP + '/api/runner' + p);
  const sig = crypto.createHmac('sha256', SECRET).update(`${t}.${method}.${url.pathname}.${method === 'GET' ? '' : b}`).digest('hex');
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Runner-Time': t, 'X-Runner-Sig': sig }, body: method === 'GET' ? undefined : b });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`${method} ${p} → ${r.status} ${j.error || ''}`), { status: r.status, body: j });
  return j;
}
const minutes = () => Math.round((Date.now() - started) / 6000) / 10;

// ドライブを読むための小さな中継（ffmpeg にはここのURLを渡す）。
// ファイルは置き場（ドライブのアカウント）ごとに分かれていることがあるので、アカウントごとにアクセストークンを40分ごとに取り直す
const tokens = new Map();
async function getToken(account) {
  const t = tokens.get(account);
  if (t && Date.now() - t.at < 40 * 60_000) return t.token;
  const token = (await call('POST', '/token', { account })).access_token;
  tokens.set(account, { token, at: Date.now() });
  return token;
}
function startProxy(driveApi) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      try {
        const [account, id] = req.url.replace(/^\/f\//, '').split('?')[0].split('/').map(decodeURIComponent);
        const headers = { Authorization: `Bearer ${await getToken(account)}` };
        if (req.headers.range) headers.Range = req.headers.range;
        const r = await fetch(`${driveApi}/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { method: req.method === 'HEAD' ? 'GET' : 'GET', headers });
        const out = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' };
        for (const h of ['content-length', 'content-range']) if (r.headers.get(h)) out[h] = r.headers.get(h);
        res.writeHead(r.status, out);
        if (req.method === 'HEAD' || !r.body) return res.end();
        for await (const chunk of r.body) { if (!res.write(chunk)) await new Promise((ok) => res.once('drain', ok)); }
        res.end();
      } catch (e) { try { res.writeHead(502); res.end(); } catch { /* */ } }
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}/f/` }));
  });
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-10000); });
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} が失敗しました（${code}）：${err.split('\n').filter(Boolean).slice(-3).join(' / ')}`))));
  });
}
async function probe(url) {
  const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', url]));
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  const rate = v?.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v?.r_frame_rate || '30/1';
  const [n, d] = rate.split('/').map(Number);
  return {
    duration: Number(j.format?.duration || 0),
    v: v ? { codec: v.codec_name, w: v.width, h: v.height, fps: d ? n / d : 30, pix: v.pix_fmt, rot: Number(v.tags?.rotate || v.side_data_list?.find((x) => x.rotation !== undefined)?.rotation || 0) } : null,
    a: a ? { codec: a.codec_name, rate: Number(a.sample_rate), ch: a.channels } : null,
  };
}
const durationOf = async (f) => Number((await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f])).trim());
const even = (x) => Math.max(2, Math.round(x / 2) * 2);

// 再開できるアップロード（YouTube・ドライブ共通）。read(pos, len) で中身を少しずつ読む
async function resumable(url, size, read, label) {
  let pos = 0, tries = 0;
  while (pos < size) {
    const len = Math.min(CHUNK, size - pos);
    try {
      const buf = await read(pos, len);
      const r = await fetch(url, { method: 'PUT', headers: { 'Content-Range': `bytes ${pos}-${pos + len - 1}/${size}` }, body: buf });
      if (r.status === 308) { const rg = r.headers.get('range'); pos = rg ? Number(rg.split('-')[1]) + 1 : pos + len; tries = 0; log(`${label} ${Math.round((pos / size) * 100)}%`); continue; }
      if (r.ok) return (await r.json()).id;
      if (r.status >= 500) throw new Error(`${label} ${r.status}`);
      throw Object.assign(new Error(`${label}が受け付けませんでした（${r.status}）`), { fatal: true });
    } catch (e) {
      if (e.fatal || ++tries > 10) throw e;
      await new Promise((ok) => setTimeout(ok, Math.min(60_000, 1000 * 2 ** (tries - 1))));
      // 送れた位置を問い合わせる
      const q = await fetch(url, { method: 'PUT', headers: { 'Content-Range': `bytes */${size}` } }).catch(() => null);
      if (q?.status === 308) { const rg = q.headers.get('range'); pos = rg ? Number(rg.split('-')[1]) + 1 : 0; }
      else if (q?.ok) return (await q.json()).id;
    }
  }
  throw new Error(`${label}への送信が終わりませんでした`);
}
const fileReaderOf = (file) => { const fd = fs.openSync(file, 'r'); return (pos, len) => { const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, pos); return buf; }; };
// ドライブのファイルを、範囲を指定して少しずつ読む（ディスクには置かない）
const driveReaderOf = (url) => async (pos, len) => {
  const r = await fetch(url, { headers: { Range: `bytes=${pos}-${pos + len - 1}` } });
  if (r.status !== 206 && r.status !== 200) throw new Error(`ドライブから読めませんでした（${r.status}）`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length !== len) throw new Error('ドライブから読んだ大きさが合いません');
  return buf;
};
class QuotaPause extends Error {}
async function toYouTube(size, read, contentType) {
  let url;
  try { url = (await call('POST', `/jobs/${SID}/youtube-session`, { size, content_type: contentType })).url; }
  catch (e) { if (e.status === 429) throw new QuotaPause('YouTubeの1日の上限のため、あとで上げ直します'); throw e; }
  return resumable(url, size, read, 'YouTube');
}
// 「ドライブにも残す」設定のとき、つないだ1本をドライブへ。失敗してもYouTubeへの送信は続ける（つなぐ前のファイルはアプリが残す）
async function toArchive(file) {
  const size = fs.statSync(file).size;
  try {
    const { url } = await call('POST', `/jobs/${SID}/archive-session`, { size });
    const id = await resumable(url, size, fileReaderOf(file), 'ドライブ');
    await call('POST', `/jobs/${SID}/archived`, { file_id: id });
    log('ドライブへの保存が終わりました');
    return true;
  } catch (e) {
    log('ドライブへの保存に失敗しました:', e.message);
    await call('POST', `/jobs/${SID}/archived`, { error: e.message }).catch(() => {});
    return false;
  }
}

async function main() {
  const job = await call('GET', `/jobs/${SID}`);
  const archiveOnly = job.youtube_done && job.archive === 'needed'; // 保存だけのやり直し
  if (!archiveOnly && !['merging', 'yt_uploading'].includes(job.status)) { log(`この提出は ${job.status} のため何もしません`); return; }
  const files = job.files.filter((f) => f.drive_file_id).sort((a, b) => a.seq - b.seq);
  if (files.length !== job.files.length || !files.length) throw new Error('ドライブのファイルがそろっていません');
  const { srv, base } = await startProxy(job.drive_api);
  if (files.length === 1) {
    // 1本：ドライブのファイルをそのまま YouTube へ
    try {
      const f = files[0];
      await call('POST', `/jobs/${SID}/stage`, { stage: 'uploading', detail: `${Math.round(f.size / 1048576)}MB` });
      const videoId = await toYouTube(Number(f.size), driveReaderOf(`${base}${encodeURIComponent(f.drive_account || 'main')}/${encodeURIComponent(f.drive_file_id)}`), job.content_type);
      log('YouTubeへの送信が終わりました');
      await call('POST', `/jobs/${SID}/done`, { video_id: videoId, duration: f.duration || null, minutes: minutes() });
    } finally { srv.close(); }
    return;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-'));
  const out = path.join(work, 'out.mp4');
  try {
    await call('POST', `/jobs/${SID}/stage`, { stage: 'probing', detail: `${files.length}本` });
    const urls = files.map((f) => `${base}${encodeURIComponent(f.drive_account || 'main')}/${encodeURIComponent(f.drive_file_id)}`);
    const info = [];
    for (const u of urls) info.push(await probe(u));
    const total = info.reduce((a, i) => a + i.duration, 0);
    log(`入力 ${files.length}本、合計 ${Math.round(total)}秒`);
    const sameFormat = info.every((i) => i.v && info[0].v && i.v.codec === info[0].v.codec && i.v.w === info[0].v.w && i.v.h === info[0].v.h && Math.abs(i.v.fps - info[0].v.fps) < 0.01 && i.v.pix === info[0].v.pix && !!i.a === !!info[0].a && (!i.a || (i.a.codec === info[0].a.codec && i.a.rate === info[0].a.rate && i.a.ch === info[0].a.ch)));
    let ok = false;
    if (sameFormat) {
      // 形式がそろっていれば、まず再エンコードなしでつなぐ
      await call('POST', `/jobs/${SID}/stage`, { stage: 'concat_copy' });
      const list = path.join(work, 'list.txt');
      fs.writeFileSync(list, urls.map((u) => `file '${u}'`).join('\n'));
      try {
        await run('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-protocol_whitelist', 'file,http,tcp', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out]);
        const d = await durationOf(out);
        ok = Math.abs(d - total) < 2;
        log(`そのまま結合：${Math.round(d)}秒 ${ok ? 'OK' : '長さが合わないので再エンコード'}`);
      } catch (e) { log('そのまま結合できませんでした。再エンコードします'); }
    }
    if (!ok) {
      await call('POST', `/jobs/${SID}/stage`, { stage: 'encoding' });
      const vids = info.filter((i) => i.v);
      const rot = (i) => Math.abs(i.v.rot) % 180 === 90;
      let W = Math.max(...vids.map((i) => (rot(i) ? i.v.h : i.v.w))), H = Math.max(...vids.map((i) => (rot(i) ? i.v.w : i.v.h)));
      const scale = Math.min(1, 1920 / Math.max(W, H), 1080 / Math.min(W, H));
      W = even(W * scale); H = even(H * scale);
      const longest = vids.reduce((a, b) => (b.duration > a.duration ? b : a));
      const fps = Math.min(60, Math.round(longest.v.fps * 1000) / 1000) || 30;
      const args = ['-hide_banner', '-v', 'error', '-stats_period', '30', '-y', '-protocol_whitelist', 'file,http,tcp,crypto,https,tls'];
      urls.forEach((u) => args.push('-i', u));
      const filters = [];
      let silent = 0;
      info.forEach((i, k) => {
        if (i.v) filters.push(`[${k}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${k}]`);
        else filters.push(`color=c=black:s=${W}x${H}:r=${fps}:d=${i.duration.toFixed(3)},format=yuv420p[v${k}]`);
        if (i.a) filters.push(`[${k}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:${i.duration.toFixed(3)}[a${k}]`);
        else { filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${i.duration.toFixed(3)}[a${k}]`); silent++; }
      });
      filters.push(`${info.map((_, k) => `[v${k}][a${k}]`).join('')}concat=n=${info.length}:v=1:a=1[v][a]`);
      args.push('-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', out);
      log(`再エンコード：${W}x${H} ${fps}fps${silent ? `、無音を${silent}本に追加` : ''}`);
      await run('ffmpeg', args);
      const d = await durationOf(out);
      if (Math.abs(d - total) >= 2) throw new Error(`結合後の長さ（${Math.round(d)}秒）が合計（${Math.round(total)}秒）と合いません`);
    }
    const duration = await durationOf(out);
    const size = fs.statSync(out).size;
    // 「ドライブにも残す」設定のときは先にドライブへ（つなぐ前のファイルは、アプリが確かめてから消す）
    if (job.archive === 'needed') await toArchive(out);
    if (archiveOnly) { await call('POST', `/jobs/${SID}/cleanup`, {}); return; }
    await call('POST', `/jobs/${SID}/stage`, { stage: 'uploading', detail: `${Math.round(size / 1048576)}MB` });
    const videoId = await toYouTube(size, fileReaderOf(out), 'video/mp4');
    log('YouTubeへの送信が終わりました');
    await call('POST', `/jobs/${SID}/done`, { video_id: videoId, duration, minutes: minutes() });
  } finally {
    srv.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch(async (e) => {
  if (e instanceof QuotaPause) { log(e.message); process.exit(0); }
  logErr('失敗:', e.message);
  try { await call('POST', `/jobs/${SID}/fail`, { error: e.message, minutes: minutes() }); } catch (e2) { logErr('結果を報告できませんでした:', e2.message); }
  process.exit(1);
});
