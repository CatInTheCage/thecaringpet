#!/usr/bin/env node
// FDA 官方动物食品召回覆盖检查（2026-12-31 新增，替代不可靠的 Petful 单一来源）
// 背景：Petful 聚合页长期停留在 2026-05 的旧条目，导致"Petful 全收录"= 假安全感。
// FDA 对脚本 fetch 有 Akamai 反爬（返回 abuse-detection 页），因此本脚本：
//   1) 先试 Node 直连 FDA；
//   2) 失败/被拦时自动走 kimi-webbridge 本地守护进程（127.0.0.1:10086）用真实 Chrome 读取；
//   3) 若浏览器通道也不可用，明确输出 UNVERIFIED（退出码 2）——绝不报"全收录"。
//
// 匹配规则（比旧版 stopword 子串匹配更严）：
//   - 已收录判定：该行的品牌/公司/产品特征词命中 recalls.ts 的 brand/company/aliases/product
//   - 额外告警：即便命中（同品牌），若 FDA 公告日期晚于库内该品牌最新 recallDate/lastVerified，
//     标为 ⚠️"同品牌有更新公告（库内最新 YYYY-MM-DD）"——防止 RAWR 新召回被 2025 H5N1 老条目掩盖
//
// 用法: npm run radar:fda   （输出终端摘要 + content-ideas/fda-recall-check-YYYY-MM-DD.md）
// 退出码: 0=库内均对得上｜1=存在待人工核实/补录项（正常提醒，不是崩溃）｜2=未能取到 FDA 数据（UNVERIFIED，绝不视为全收录）
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const FDA_URL = 'https://www.fda.gov/animal-veterinary/safety-health/recalls-withdrawals';
const WB_URL = process.env.WEBBRIDGE_URL || 'http://127.0.0.1:10086/command';
const SESSION = 'fda-recall-coverage';
const TODAY = new Date().toISOString().slice(0, 10);

async function webbridge(action, args, timeoutMs = 40000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(WB_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, args, session: SESSION }),
      signal: ctrl.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function fetchFdaDirect() {
  const res = await fetch(FDA_URL, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36' },
    signal: AbortSignal.timeout(15000),
    redirect: 'follow',
  });
  const html = await res.text();
  if (!res.ok || html.includes('abuse-detection') || html.includes('Not found')) return null;
  return html;
}

function parseHtmlRows(html) {
  const rows = [];
  for (const tr of html.match(/<tr[^>]*>([\s\S]*?)<\/tr>/gi) || []) {
    const text = tr.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const m = text.match(/^(\d{2}\/\d{2}\/\d{4})\s+(.*)$/);
    const link = (tr.match(/href="([^"]*safety-alerts[^"]*)"/i) || [])[1] || '';
    if (m) rows.push({ dateRaw: m[1], rest: m[2].trim(), url: link.startsWith('http') ? link : 'https://www.fda.gov' + link });
  }
  return rows;
}

function toIso(mmddyyyy) {
  const [m, d, y] = mmddyyyy.split('/');
  return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

// 从 recalls.ts 解析已知 brand/company/aliases/product 及每条 recallDate / lastVerified
async function loadDataset() {
  const ts = await readFile(path.join(ROOT, 'src/data/recalls.ts'), 'utf8');
  const blocks = ts.split(/\n\t\{\n/).slice(1);
  const entries = [];
  for (const b of blocks) {
    const slug = (b.match(/slug:\s*'([^']+)'/) || [])[1];
    const brand = (b.match(/brand:\s*'([^']+)'/) || [])[1] || '';
    const company = (b.match(/company:\s*'([^']+)'/) || [])[1] || '';
    const product = (b.match(/product:\s*'([^']+)'/) || [])[1] || '';
    const aliases = (b.match(/aliases:\s*\[([^\]]*)\]/) || [, ''])[1];
    const aliasList = [...aliases.matchAll(/'([^']+)'/g)].map((x) => x[1]);
    const dates = [
      (b.match(/recallDate:\s*'([^']+)'/) || [])[1],
      (b.match(/lastVerified:\s*'([^']+)'/) || [])[1],
    ].filter(Boolean).sort();
    entries.push({ slug, brand, company, product, aliases: aliasList, latestDate: dates[dates.length - 1] || '' });
  }
  return entries;
}

const STOP = new Set(['food', 'foods', 'recipe', 'recipes', 'formula', 'natural', 'choice', 'edge', 'family', 'farms', 'supply', 'nutrition', 'health', 'frozen', 'fresh', 'freeze', 'dried', 'raw', 'chicken', 'beef', 'lamb', 'turkey', 'fish', 'salmon', 'treat', 'treats', 'dry', 'wet', 'brand', 'name', 'laboratories', 'products', 'product', 'company', 'llc', 'inc', 'corp', 'supplement', 'supplements', 'vitamin', 'vitamins', 'pharmacy', 'pet', 'pets', 'dog', 'dogs', 'cat', 'cats', 'animal', 'veterinary', 'puppy', 'kitten', 'adult', 'grain', 'free', 'no', 'the', 'and', 'for', 'with', 'from', 'complete']);
function tokensFrom(s) {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w));
}
function matchEntry(text, entries) {
  const t = text.toLowerCase();
  const hits = [];
  for (const e of entries) {
    // 只对 brand/company/alias 建匹配词（product 泛词不作单独命中依据）
    // 品牌/公司名：整体词序出现即算（可信名称，即便含 raw/food 等词如 "Raw Basics"）
    const names = [e.brand, e.company].filter(Boolean).map((s) => s.toLowerCase());
    const hitName = names.find((n) => {
      const raw = n.replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
      const parts = raw.split(' ').filter((x) => !['llc', 'inc', 'ltd', 'corp', 'corporation', 'company', 'dba', 'co'].includes(x));
      return parts.length >= 1 && t.includes(parts.join(' '));
    });
    // 别名：多词要求每个词都非泛词（排除 "raw cat food" 这类通用别名造成的假命中）；单词要求 ≥5 字符非泛词
    const hitAlias = e.aliases.map((a) => a.toLowerCase()).find((a) => {
      const parts = a.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
      if (parts.length >= 2) return parts.every((x) => x.length >= 3 && !STOP.has(x)) && parts.every((x) => t.includes(x));
      return parts.length === 1 && parts[0].length >= 5 && !STOP.has(parts[0]) && t.includes(parts[0]);
    });
    if (hitName || hitAlias) hits.push({ e, how: hitName || hitAlias });
  }
  return hits;
}

// 非犬猫宠物食品过滤（马/牛/牲畜干草等只在标题明确非宠物食物时提示跳过，不静默吞掉）
function isCompanionAnimalFood(rowText) {
  if (/hay|cattle|crystalyx|bovine|swine|equine|horse feed|livestock/i.test(rowText)) return false;
  // 兽医处方药注射剂/动物用药（非食品）单列给人工知悉，不作为召回检查器"漏收录"报错
  if (/for injection|vial\b|injectable|toxicology.*vial/i.test(rowText) && !/food|treat|chew/i.test(rowText)) return false;
  return true;
}

async function main() {
  let rows = [];
  let mode = 'direct';
  const html = await fetchFdaDirect().catch(() => null);
  if (html) rows = parseHtmlRows(html);

  if (!rows.length) {
    mode = 'webbridge-chrome';
    let nav = await webbridge('navigate', { url: FDA_URL, newTab: true, group_title: 'FDA 召回覆盖检查' }, 45000);
    // navigate 超时时标签页往往已加载，继续尝试 evaluate
    await new Promise((r) => setTimeout(r, 6000));
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await webbridge('evaluate', {
        code: `(()=>{const out=[];for(const tr of document.querySelectorAll('table tbody tr')){const t=tr.textContent.replace(/\\s+/g,' ').trim();const m=t.match(/^(\\d{2}\\/\\d{2}\\/\\d{4})\\s+(.*)$/);const a=tr.querySelector('a');if(m)out.push({dateRaw:m[1],rest:m[2].trim(),url:a?a.href:''});}return JSON.stringify({url:location.href,n:out.length,rows:out})})()`,
      }, 30000);
      const val = r?.data?.value;
      if (typeof val === 'string') {
        const parsed = JSON.parse(val);
        if (parsed.n > 0) { rows = parsed.rows; break; }
      }
      await new Promise((r) => setTimeout(r, 4000));
    }
    if (rows.length) {
      // 顺手关掉本次打开的 FDA 标签组
      await webbridge('close_session', {}, 10000).catch(() => {});
    }
  }

  if (!rows.length) {
    console.log('❌ FDA 覆盖检查 UNVERIFIED：直连被反爬拦截，且 webbridge 浏览器通道不可用。请手动打开 FDA Animal Recalls 页核对，切勿假定全收录。');
    process.exit(2);
  }

  const entries = await loadDataset();
  const sorted = rows.map((r) => ({ ...r, dateIso: toIso(r.dateRaw) })).sort((a, b) => (a.dateIso < b.dateIso ? 1 : -1));
  const companion = sorted.filter((r) => isCompanionAnimalFood(r.rest));

  const out = { date: TODAY, mode, totalRows: sorted.length, companionRows: companion.length, needsReview: [], matched: [], nonFoodSkipped: sorted.filter((r) => !isCompanionAnimalFood(r.rest)) };
  for (const r of companion) {
    const matches = matchEntry(r.rest, entries);
    const maxKnown = matches.map((m) => m.e.latestDate).filter(Boolean).sort().pop() || '';
    if (!matches.length) {
      out.needsReview.push({ ...r, reason: '未命中任何已知品牌/公司词' });
    } else if (r.dateIso > maxKnown) {
      // 注意：新公告的 FDA 发布日常晚于旧条目的 lastVerified，故只对"晚于 recallDate"的情况高亮为可能新召回
      out.needsReview.push({ ...r, reason: `命中同品牌/关键词（${matches[0].e.slug}），但公告日 ${r.dateIso} 晚于库内记录日期 ${maxKnown}，需确认是否为新一批次/新事件` });
    } else {
      out.matched.push(r);
    }
  }

  const lines = [
    `# FDA 官方召回覆盖检查 — ${TODAY}`,
    '',
    `抓取方式：${mode}｜FDA 表格前 ${sorted.length} 条｜排除牲畜饲料后 ${companion.length} 条待比`,
    '',
    `## ⚠️ 需人工核实/补录（${out.needsReview.length} 条）`,
    '',
    ...(out.needsReview.length
      ? out.needsReview.map((r) => `- **[${r.dateIso}] ${r.rest}**\n  - 原因：${r.reason}\n  - FDA：${r.url}`)
      : ['- 无：本次 FDA 表内犬猫食品条目均与库内记录日期对得上']),
    '',
    `## 已覆盖（${out.matched.length} 条）`,
    ...out.matched.map((r) => `- ${r.dateIso} ${r.rest.slice(0, 90)}`),
    '',
    `跳过（明确牲畜/干草饲料，非犬猫食品）：${out.nonFoodSkipped.length} 条`,
  ];
  const file = path.join(ROOT, 'content-ideas', `fda-recall-check-${TODAY}.md`);
  await writeFile(file, lines.join('\n') + '\n');
  console.log(lines.slice(0, 12).join('\n'));
  if (out.needsReview.length) {
    out.needsReview.slice(0, 10).forEach((r) => console.log(`⚠️ [${r.dateIso}] ${r.rest.slice(0, 80)} — ${r.reason.slice(0, 70)}`));
  }
  console.log(`\n报告已写入 ${file}（来源 ${mode}）`);
  process.exit(out.needsReview.length ? 1 : 0);
}

main().catch((e) => {
  console.error('FDA 覆盖检查失败（UNVERIFIED，不等于全收录）:', e.message);
  process.exit(2);
});
