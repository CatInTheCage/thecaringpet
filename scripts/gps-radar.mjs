// GPS/摄像头簇 Reddit 专项采集（2026-12-27）
// 用法: node scripts/gps-radar.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = 'content-ideas/raw/gps-cluster/2026-12-27';
fs.mkdirSync(OUT, { recursive: true });

const TOPICS = [
  { id: 'gps-collar', q: 'gps collar for dogs', subs: 'dogs,DogAdvice,hikingwithdogs' },
  { id: 'dog-escapes', q: 'dog keeps escaping yard or running away', subs: 'dogs,DogAdvice,dogtraining' },
  { id: 'pet-camera-anxiety', q: 'pet camera for separation anxiety monitoring', subs: 'dogs,DogAdvice' },
  { id: 'furbo', q: 'furbo camera review worth it', subs: 'dogs,DogAdvice' },
];

const cert = spawnSync('python3', ['-I', '-c', 'import certifi;print(certifi.where())'], { encoding: 'utf8' }).stdout.trim();

function run(topic) {
  return new Promise((resolve) => {
    const file = path.join(OUT, `${topic.id}.json`);
    const args = [
      `${process.env.HOME}/.claude/skills/last30days/scripts/last30days.py`, topic.q,
      '--search', 'reddit',
      '--subreddits', topic.subs,
      '--days', '30',
      '--emit', 'json',
      '--json-profile', 'raw',
      '--no-browser-cookies',
      '--output', file,
    ];
    const p = spawn('python3', args, {
      env: { ...process.env, SSL_CERT_FILE: cert, REQUESTS_CA_BUNDLE: cert },
      maxBuffer: 64 * 1024 * 1024,
    });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const kill = setTimeout(() => p.kill('SIGKILL'), 6 * 60 * 1000);
    p.on('close', (code) => {
      clearTimeout(kill);
      fs.writeFileSync(file, out || JSON.stringify({ error: 'empty', stderr: err.slice(0, 500) }));
      console.log(`${topic.id}: exit=${code} bytes=${out.length}`);
      resolve();
    });
  });
}

for (const t of TOPICS) { console.log(`→ ${t.id} (${t.q})`); await run(t); }
console.log('done');
