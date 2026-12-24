// 丰容/焦虑簇专项 Reddit 采集（2026-12-21 主簇转向后）
// 用法: node scripts/enrichment-radar.mjs   （串行 4 主题, last30days --json-profile=raw）
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = 'content-ideas/raw/enrichment/2026-12-21';
fs.mkdirSync(OUT, { recursive: true });

const TOPICS = [
  { id: 'snuffle-mat', q: 'snuffle mat for dogs' },
  { id: 'lick-mat', q: 'lick mat for dogs anxiety boredom' },
  { id: 'puzzle-feeder', q: 'puzzle feeder dog boredom' },
  { id: 'separation-anxiety', q: 'dog separation anxiety home alone' },
];

const cert = spawnSync('python3', ['-I', '-c', 'import certifi;print(certifi.where())'], { encoding: 'utf8' }).stdout.trim();

function run(topic) {
  return new Promise((resolve) => {
    const file = path.join(OUT, `${topic.id}.json`);
    const args = [
      `${process.env.HOME}/.claude/skills/last30days/scripts/last30days.py`, topic.q,
      '--search', 'reddit',
      '--subreddits', 'dogs,DogAdvice,puppy101,dogtraining,DogFood',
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
      console.log(`${topic.id}: exit=${code} bytes=${out.length} → ${file}${err ? ' | stderr: ' + err.slice(0, 150) : ''}`);
      resolve();
    });
  });
}

for (const t of TOPICS) {
  console.log(`→ ${t.id} (${t.q})`);
  await run(t);
}
console.log('done');
