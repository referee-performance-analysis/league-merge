#!/usr/bin/env node
// 作業用ドライブに届いた提出を、ギガファイル便にも送るジョブ（YouTubeへ上げる merge.mjs とは別に動く）。
//  ・1本：ドライブのファイルを、そのままギガファイル便へ（再エンコードなし・ディスクに置かない）
//  ・複数本：ffmpeg で1本にしてからギガファイル便へ（形式がそろっていれば再エンコードなし）
//  ・送ったあと、アプリが決めたダウンロードパスワードを付け、パスワードなしでは落とせないこと、
//    パスワードありなら同じ中身が落とせることを確かめてから、アプリに知らせる
// このジョブが失敗しても、YouTubeへの処理には何も影響しない（アプリは別々に記録し、やり直しもこちらだけ）。
//
//   APP_URL=https://league-upload.xxx.workers.dev RUNNER_SECRET=... node giga.mjs <submission_id>
//   node giga.mjs --selftest     … アプリにつながず、試しのファイルで送る・パスワード・確かめる・消すを一通り行う
//
// ギガファイル便には公式のAPIがないため、ウェブ画面が使っている送り方を使う。サイトの作りが変わると動かなくなることがある。
// そのときは --selftest が失敗するので、すぐ分かる。
// ログにはURL・パスワード・削除キー・チーム名・ファイル名を出さない（公開リポジトリで使う前提）。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const APP = (process.env.APP_URL || '').replace(/\/$/, '');
const SECRET = process.env.RUNNER_SECRET || '';
const SELFTEST = process.argv.includes('--selftest') || (!process.env.SUBMISSION_ID && !process.argv[2] && process.env.GITHUB_ACTIONS === 'true');
const SID = SELFTEST ? '' : process.argv[2] || process.env.SUBMISSION_ID;
const GF_TOP = process.env.GIGAFILE_TOP || 'https://gigafile.nu/'; // 試験のときだけ模擬サーバーに向ける
const GF_TEST = !!process.env.GIGAFILE_TOP;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const GF_CHUNK = Number(process.env.GIGAFILE_CHUNK_MB || 100) * 1048576; // ウェブ画面と同じ100MBずつ
const LIFETIMES = [5, 7, 14, 30, 60, 100, 150];
const started = Date.now();

function scrub(x) {
  return String(x ?? '')
    .replace(/https?:\/\/[^\s'"）)]+/g, '(URL)')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '(メール)')
    .replace(/\b(ya29\.|1\/\/)[\w.-]+/g, '(トークン)')
    .replace(/[A-Za-z0-9_-]{25,}/g, '(ID)')
    .slice(0, 300);
}
const secrets = new Set();
// GitHub Actions のログで、この値を必ず伏せる（ログに出す気はないが、万一のため）
function hide(v) {
  if (!v) return;
  secrets.add(String(v));
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::add-mask::${v}`);
}
const unhide = (s) => { let t = String(s ?? ''); for (const v of secrets) if (v.length >= 3) t = t.split(v).join('(伏せ字)'); return t; };
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a.map((x) => scrub(unhide(x))));
const logErr = (...a) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a.map((x) => scrub(unhide(x))));
const minutes = () => Math.round((Date.now() - started) / 6000) / 10;
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---------------------------------------------------------------- アプリとのやりとり（merge.mjs と同じ署名）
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

// ---------------------------------------------------------------- ドライブを読む中継（merge.mjs と同じ）
const tokens = new Map();
async function getToken(account) {
  const t = tokens.get(account);
  if (t && Date.now() - t.at < 40 * 60_000) return t.token;
  const token = (await call('POST', '/token', { account, purpose: 'giga', submission_id: SID })).access_token;
  hide(token);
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
        const r = await fetch(`${driveApi}/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { headers });
        const out = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' };
        for (const h of ['content-length', 'content-range']) if (r.headers.get(h)) out[h] = r.headers.get(h);
        res.writeHead(r.status, out);
        if (req.method === 'HEAD' || !r.body) return res.end();
        for await (const chunk of r.body) { if (!res.write(chunk)) await new Promise((ok) => res.once('drain', ok)); }
        res.end();
      } catch { try { res.writeHead(502); res.end(); } catch { /* */ } }
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}/f/` }));
  });
}
const fileReaderOf = (file) => { const fd = fs.openSync(file, 'r'); return async (pos, len) => { const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, pos); return buf; }; };
const driveReaderOf = (url) => async (pos, len) => {
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(url, { headers: { Range: `bytes=${pos}-${pos + len - 1}` } });
      if (r.status !== 206 && r.status !== 200) throw new Error(`ドライブから読めませんでした（${r.status}）`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length !== len) throw new Error('ドライブから読んだ大きさが合いません');
      return buf;
    } catch (e) { last = e; await wait(2000 * (i + 1)); }
  }
  throw last;
};

// ---------------------------------------------------------------- つなぐ（merge.mjs と同じ考え方）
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
async function mergeTo(urls, work, out) {
  const info = [];
  for (const u of urls) info.push(await probe(u));
  const total = info.reduce((a, i) => a + i.duration, 0);
  log(`入力 ${urls.length}本、合計 ${Math.round(total)}秒`);
  const same = info.every((i) => i.v && info[0].v && i.v.codec === info[0].v.codec && i.v.w === info[0].v.w && i.v.h === info[0].v.h && Math.abs(i.v.fps - info[0].v.fps) < 0.01 && i.v.pix === info[0].v.pix && !!i.a === !!info[0].a && (!i.a || (i.a.codec === info[0].a.codec && i.a.rate === info[0].a.rate && i.a.ch === info[0].a.ch)));
  if (same) {
    const list = path.join(work, 'list.txt');
    fs.writeFileSync(list, urls.map((u) => `file '${u}'`).join('\n'));
    try {
      await run('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-protocol_whitelist', 'file,http,tcp', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out]);
      const d = await durationOf(out);
      if (Math.abs(d - total) < 2) { log(`そのまま結合：${Math.round(d)}秒`); return; }
      log('長さが合わないので再エンコードします');
    } catch { log('そのまま結合できませんでした。再エンコードします'); }
  }
  const vids = info.filter((i) => i.v);
  const rot = (i) => Math.abs(i.v.rot) % 180 === 90;
  let W = Math.max(...vids.map((i) => (rot(i) ? i.v.h : i.v.w))), H = Math.max(...vids.map((i) => (rot(i) ? i.v.w : i.v.h)));
  const scale = Math.min(1, 1920 / Math.max(W, H), 1080 / Math.min(W, H));
  W = even(W * scale); H = even(H * scale);
  const longest = vids.reduce((a, b) => (b.duration > a.duration ? b : a));
  const fps = Math.min(60, Math.round(longest.v.fps * 1000) / 1000) || 30;
  const args = ['-hide_banner', '-v', 'error', '-stats_period', '30', '-y', '-protocol_whitelist', 'file,http,tcp'];
  urls.forEach((u) => args.push('-i', u));
  const filters = [];
  info.forEach((i, k) => {
    if (i.v) filters.push(`[${k}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${k}]`);
    else filters.push(`color=c=black:s=${W}x${H}:r=${fps}:d=${i.duration.toFixed(3)},format=yuv420p[v${k}]`);
    if (i.a) filters.push(`[${k}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:${i.duration.toFixed(3)}[a${k}]`);
    else filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${i.duration.toFixed(3)}[a${k}]`);
  });
  filters.push(`${info.map((_, k) => `[v${k}][a${k}]`).join('')}concat=n=${info.length}:v=1:a=1[v][a]`);
  args.push('-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', out);
  log(`再エンコード：${W}x${H} ${fps}fps`);
  await run('ffmpeg', args);
  const d = await durationOf(out);
  if (Math.abs(d - total) >= 2) throw new Error(`結合後の長さ（${Math.round(d)}秒）が合計（${Math.round(total)}秒）と合いません`);
}

// ---------------------------------------------------------------- ギガファイル便
class Jar {
  m = new Map();
  take(r) {
    const list = r.headers.getSetCookie?.() || (r.headers.get('set-cookie') ? [r.headers.get('set-cookie')] : []);
    for (const sc of list) { const kv = sc.split(';')[0]; const i = kv.indexOf('='); if (i > 0) this.m.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); }
  }
  header() { return [...this.m].map(([k, v]) => `${k}=${v}`).join('; '); }
}
async function gf(jar, url, opts = {}) {
  const headers = { 'User-Agent': UA, Referer: GF_TOP, ...(jar.m.size ? { Cookie: jar.header() } : {}), ...(opts.headers || {}) };
  const r = await fetch(url, { ...opts, headers, signal: opts.signal || AbortSignal.timeout(opts.timeout || 180_000) });
  jar.take(r);
  return r;
}
const okHost = (h) => (GF_TEST ? true : /^\d{1,3}\.gigafile\.nu$/i.test(h));
// トップページの var server = "46.gigafile.nu"; から、送り先のサーバーを知る
async function gfServer(jar) {
  const html = await (await gf(jar, GF_TOP, { timeout: 30_000 })).text();
  const m = html.match(/var\s+server\s*=\s*["']([^"']+)["']/);
  if (!m) throw new Error('ギガファイル便のページの作りが変わったようです（送り先のサーバーが見つかりません）');
  if (!okHost(m[1].split(':')[0])) throw new Error('ギガファイル便の送り先が見慣れない形です');
  return `${new URL(GF_TOP).protocol}//${m[1]}`;
}
// ウェブ画面と同じ形の、32文字の送信ID
function uploadId() {
  const h = crypto.randomBytes(16).toString('hex').split('');
  h[12] = '4'; h[16] = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  return h.join('');
}
async function gfJson(r, what) {
  if (r.status >= 500) throw Object.assign(new Error(`${what}：ギガファイル便のサーバーの不調（${r.status}）`), { retry: true });
  if (r.status >= 400) throw new Error(`${what}：ギガファイル便が受け付けませんでした（${r.status}）`);
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { throw new Error(`${what}：ギガファイル便の返事の形が変わったようです`); }
  return j;
}
async function gfUpload(jar, base, name, size, read, lifetime, onProgress) {
  const id = uploadId();
  const chunks = Math.max(1, Math.ceil(size / GF_CHUNK));
  let res = null;
  for (let idx = 0; idx < chunks; idx++) {
    const pos = idx * GF_CHUNK, len = Math.min(GF_CHUNK, size - pos);
    const buf = await read(pos, len);
    let tries = 0;
    for (;;) {
      try {
        const fd = new FormData();
        fd.append('id', id); fd.append('name', name); fd.append('chunk', String(idx)); fd.append('chunks', String(chunks));
        fd.append('file', new Blob([buf], { type: 'application/octet-stream' }), name);
        fd.append('lifetime', String(lifetime));
        const r = await gf(jar, `${base}/upload_chunk.php`, { method: 'POST', body: fd, timeout: 15 * 60_000 });
        const j = await gfJson(r, '送信');
        if (j.status !== 0) throw new Error(`送信：ギガファイル便が受け付けませんでした（status ${j.status}）`);
        res = j;
        break;
      } catch (e) {
        // 通信の切れ・タイムアウト・5xx は同じ部分を送り直す（ウェブ画面も同じく送り直す）
        const net = e.retry || e.name === 'TimeoutError' || e.name === 'AbortError' || e.cause || /fetch failed|ECONN|socket/i.test(e.message);
        if (!net || ++tries > 30) throw e;
        log(`送信が途切れました。10秒後に送り直します（${tries}回目）`);
        await wait(10_000);
      }
    }
    onProgress?.(pos + len, size);
  }
  if (!res?.url || !res.delkey) throw new Error('送信は終わりましたが、ギガファイル便からリンクが返ってきませんでした');
  const u = new URL(res.url);
  if (!okHost(u.hostname) || !/^\/[0-9A-Za-z-]+$/.test(u.pathname)) throw new Error('ギガファイル便から返ってきたリンクが見慣れない形です');
  return { url: res.url, file: res.filename || u.pathname.slice(1), key: u.pathname.slice(1), delkey: res.delkey };
}
async function gfSetDlkey(jar, base, file, delkey, dlkey) {
  const q = new URLSearchParams({ file, delkey, dlkey });
  const j = await gfJson(await gf(jar, `${base}/set_dlkey.php?${q}`, { timeout: 30_000 }), 'パスワードの設定');
  return j.status === 0;
}
async function gfRemove(url, file, delkey) {
  try {
    const base = new URL(url).origin;
    const q = new URLSearchParams({ file, delkey });
    const j = await gfJson(await gf(new Jar(), `${base}/remove.php?${q}`, { timeout: 30_000 }), '削除');
    return j.status === 0;
  } catch { return false; }
}
// ダウンロードの入り口を開き、先頭の部分だけ読む（全部は落とさない）
async function gfHead(url, key, dlkey, n) {
  const jar = new Jar();
  await gf(jar, url, { timeout: 30_000 }).then((r) => r.arrayBuffer()).catch(() => {});
  const q = new URLSearchParams({ file: key, ...(dlkey ? { dlkey } : {}) });
  const ctl = new AbortController();
  const r = await gf(jar, `${new URL(url).origin}/download.php?${q}`, { headers: { Range: `bytes=0-${n - 1}` }, signal: ctl.signal, timeout: 60_000 });
  const type = r.headers.get('content-type') || '';
  const total = Number((r.headers.get('content-range') || '').split('/')[1]) || (r.status === 200 ? Number(r.headers.get('content-length')) : 0);
  const parts = []; let got = 0;
  if (r.body && (r.status === 200 || r.status === 206)) {
    for await (const c of r.body) { parts.push(Buffer.from(c)); got += c.length; if (got >= n) break; }
  }
  ctl.abort();
  return { status: r.status, type, total, head: Buffer.concat(parts).subarray(0, n) };
}
// パスワードなしでは中身が出ず、パスワードありなら送った中身の先頭と大きさが合うことを確かめる
async function gfVerify(url, key, dlkey, expectHead, size) {
  const n = expectHead.length;
  let ok = null;
  for (let i = 0; i < 6 && !ok; i++) {
    if (i) await wait(10_000); // 送った直後はまだ準備中のことがある
    const r = await gfHead(url, key, dlkey, n).catch((e) => ({ status: 0, error: e.message, head: Buffer.alloc(0) }));
    if (r.head.length === n && r.head.equals(expectHead) && (!r.total || r.total === size)) ok = r;
  }
  if (!ok) throw new Error('パスワードを付けた後、ギガファイル便から同じ中身を落とせることを確かめられませんでした');
  const nokey = await gfHead(url, key, '', n).catch(() => ({ head: Buffer.alloc(0) }));
  if (nokey.head.length === n && nokey.head.equals(expectHead)) throw new Error('パスワードなしでも落とせる状態でした（パスワードが効いていません）');
  return true;
}
// 送る・パスワード・確かめるまで。途中で失敗したら、送ったものは消しておく（パスワードなしで残さない）
async function sendToGigafile({ name, size, read, lifetime, dlkey, onProgress }) {
  if (!LIFETIMES.includes(lifetime)) throw new Error(`保持期限 ${lifetime}日 は選べません（${LIFETIMES.join('・')}日から）`);
  if (!/^[0-9A-Za-z]{1,4}$/.test(dlkey || '')) throw new Error('ダウンロードパスワードの形が違います');
  hide(dlkey);
  const jar = new Jar();
  const base = await gfServer(jar);
  const head = await read(0, Math.min(65536, size));
  const up = await gfUpload(jar, base, name, size, read, lifetime, onProgress);
  hide(up.delkey);
  log('ギガファイル便への送信が終わりました。パスワードを付けます');
  try {
    let set = false;
    for (let i = 0; i < 3 && !set; i++) { if (i) await wait(5000); set = await gfSetDlkey(jar, base, up.file, up.delkey, dlkey).catch(() => false); }
    if (!set) throw new Error('ダウンロードパスワードを付けられませんでした');
    await gfVerify(up.url, up.key, dlkey, head, size);
    log('パスワードなしでは落とせず、パスワードありなら同じ中身が落とせることを確かめました');
    return up;
  } catch (e) {
    const removed = await gfRemove(up.url, up.file, up.delkey);
    log(removed ? '確かめられなかったので、送ったファイルは消しました' : '送ったファイルを消せませんでした（期限で自動的に消えます）');
    throw e;
  }
}

// ---------------------------------------------------------------- 動作確認（アプリにつながない）
async function selftest() {
  log('動作確認：試しのファイル（3MB）を、保持5日・パスワードつきで送り、確かめてから消します');
  const data = crypto.randomBytes(3 * 1048576 + 123);
  const dlkey = crypto.randomBytes(8).toString('base64').replace(/[^0-9A-Za-z]/g, '').slice(0, 4).padEnd(4, 'x');
  const up = await sendToGigafile({ name: 'league-upload-selftest.bin', size: data.length, read: async (p, l) => data.subarray(p, p + l), lifetime: 5, dlkey });
  const removed = await gfRemove(up.url, up.file, up.delkey);
  log(removed ? '試しのファイルを消しました' : '試しのファイルを消せませんでした（5日で自動的に消えます）');
  log('動作確認OK：送る・パスワードを付ける・パスワードで落とす・パスワードなしでは落とせない、がすべてできました');
}

// ---------------------------------------------------------------- 本番：提出1件
async function main() {
  const job = await call('GET', `/giga/${SID}`);
  hide(job.dlkey);
  if (job.state !== 'running') { log(`この提出のギガファイル便の状態は ${job.state} のため何もしません`); return; }
  const files = job.files.filter((f) => f.drive_file_id).sort((a, b) => a.seq - b.seq);
  if (files.length !== job.files.length || !files.length) throw new Error('作業用ドライブのファイルがそろっていません（もう消えた可能性があります）');
  const { srv, base } = await startProxy(job.drive_api);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'giga-'));
  try {
    let size, read;
    const urls = files.map((f) => `${base}${encodeURIComponent(f.drive_account || 'main')}/${encodeURIComponent(f.drive_file_id)}`);
    if (files.length === 1) {
      size = Number(files[0].size); read = driveReaderOf(urls[0]);
      await call('POST', `/giga/${SID}/stage`, { stage: 'uploading', detail: `${Math.round(size / 1048576)}MB` });
    } else {
      await call('POST', `/giga/${SID}/stage`, { stage: 'merging', detail: `${files.length}本` });
      const out = path.join(work, 'out.mp4');
      await mergeTo(urls, work, out);
      size = fs.statSync(out).size; read = fileReaderOf(out);
      await call('POST', `/giga/${SID}/stage`, { stage: 'uploading', detail: `${Math.round(size / 1048576)}MB` });
    }
    let lastPct = -1;
    const up = await sendToGigafile({
      name: job.name, size, read, lifetime: Number(job.lifetime), dlkey: job.dlkey,
      onProgress: (sent, total) => { const pct = Math.floor((sent / total) * 10) * 10; if (pct !== lastPct) { lastPct = pct; log(`ギガファイル便 ${pct}%`); } },
    });
    const res = await call('POST', `/giga/${SID}/done`, { url: up.url, file: up.file, delkey: up.delkey, bytes: size, minutes: minutes() });
    // 送っている間に取り消された提出なら、送ったものを消す
    if (res.remove) {
      const removed = await gfRemove(up.url, up.file, up.delkey);
      await call('POST', `/giga/${SID}/removed`, { ok: removed }).catch(() => {});
      log(removed ? '取り消された提出なので、ギガファイル便から消しました' : '取り消された提出ですが、ギガファイル便から消せませんでした');
    } else log('ギガファイル便の記録をアプリに送りました');
  } finally {
    srv.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (SELFTEST) {
  selftest().then(() => process.exit(0)).catch((e) => { logErr('動作確認NG:', e.message); process.exit(1); });
} else {
  if (!APP || !SECRET || !SID) { logErr('APP_URL, RUNNER_SECRET と提出番号が必要です'); process.exit(2); }
  if (!/^S[A-Za-z0-9_-]{6,24}$/.test(SID)) { logErr('提出番号の形が違います'); process.exit(2); }
  main().catch(async (e) => {
    logErr('失敗:', e.message);
    try { await call('POST', `/giga/${SID}/fail`, { error: unhide(e.message), minutes: minutes() }); } catch (e2) { logErr('結果を報告できませんでした:', e2.message); }
    process.exit(1);
  });
}
