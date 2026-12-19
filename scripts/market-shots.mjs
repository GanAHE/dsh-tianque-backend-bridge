// 市场展示截图工具：启动本地 DSH Web GUI，走到插件设置页，
// 对隐私信息（用户名、路径、会话 id 等）打码后压缩存到 dsh-market/screenshots/。
//
// 发布到开源仓库前必须保证截图里没有真实会话内容：脚本默认开启打码，
// 并把会话列表折叠成演示数据；需要原样截图时显式传 --raw。
//
// 用法：node scripts/market-shots.mjs explore   —— 打印可点击导航结构
//       node scripts/market-shots.mjs shots     —— 截图并落盘（默认打码）
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'dsh-market', 'screenshots');
const GUI_URL = process.env.DSH_GUI_URL || 'http://127.0.0.1:3080';
// 浏览器 profile 目录：默认放仓库内（已 gitignore），可用环境变量指到别处。
const PROFILE_DIR = process.env.DSH_SHOTS_PROFILE || path.join(ROOT, '.shots-profile');
// --raw：跳过脱敏（仅用于本地自检，不要把这类产物提交进仓库）。
const RAW = process.argv.includes('--raw');

/** 解析 puppeteer-core：优先仓库内安装，其次上一级目录（monorepo 场景）。 */
function loadPuppeteer() {
  const candidates = [import.meta.url, path.join(ROOT, '..', 'package.json')];
  for (const from of candidates) {
    try {
      return createRequire(from)('puppeteer-core');
    } catch {
      // 换下一个候选位置。
    }
  }
  throw new Error(
    'puppeteer-core 未安装：请在插件目录执行 npm i -D puppeteer-core（不含浏览器内核，脚本使用本机 Chrome/Edge）',
  );
}

const puppeteer = loadPuppeteer();

const BROWSERS = [
  process.env.DSH_SHOTS_BROWSER,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch() {
  for (const exe of BROWSERS) {
    if (fs.existsSync(exe)) {
      return puppeteer.launch({
        executablePath: exe,
        headless: 'new',
        // 持久化 profile：配对一次后 cookie 保留，后续运行免再批准
        userDataDir: PROFILE_DIR,
        args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,1200'],
      });
    }
  }
  throw new Error('no browser executable found');
}

// 在页面里按文本/aria 找第一个可见可点元素并点击，返回其文本
// 命中多个时取文本最短的那个：最短即最深的叶子节点，避免点到包住整段正文的容器。
async function clickByText(page, source, selectors) {
  return page.evaluate((src, sel) => {
    const re = new RegExp(src);
    let best = null;
    for (const n of document.querySelectorAll(sel)) {
      const t = (n.textContent || '').trim();
      const aria = n.getAttribute('aria-label') || '';
      if (!re.test(t) && !re.test(aria)) continue;
      const r = n.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const label = t.slice(0, 60) || aria;
      if (best === null || label.length < best.label.length) best = { node: n, label };
    }
    if (best === null) return null;
    best.node.click();
    return best.label;
  }, source, selectors);
}

// 发布前的脱敏：用户名、磁盘路径、会话 id、真实会话标题都可能出现在页面上。
// 截图脚本产出会进公开仓库，这里把可识别的字符串换成演示值。
//
// 匹配必须保守：只认「独立的路径段 / 独立的 id」，
// 不能跨空白贪婪匹配——否则一整段正文会被替换成占位符，截图直接变废。
const DEMO_PATTERNS = [
  // 磁盘路径：Windows 盘符路径与 Unix 家目录路径，段内不允许空格与中文
  [/[A-Za-z]:\\[A-Za-z0-9._-]+(?:\\[A-Za-z0-9._-]+)*/g, 'C:\\demo\\project'],
  [/\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*/g, '/home/demo/project'],
  // 会话 id / 后端会话 id
  [/\bses_[0-9a-z]{4,}\b/g, 'ses_demo01'],
  [/\bsession-[0-9a-f]{8,}\b/g, 'session-demo01'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, 'session-demo01'],
];

// 把用户名等隐私串替换掉（文本节点 + 输入框值）
async function maskPrivacy(page) {
  if (RAW) return 0;
  return page.evaluate((patterns) => {
    let n = 0;
    const apply = (text) => {
      let next = text;
      for (const [re, to] of patterns) next = next.replace(new RegExp(re.source, re.flags), to);
      return next;
    };
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walk.nextNode())) {
      if (!node.nodeValue) continue;
      const next = apply(node.nodeValue);
      if (next !== node.nodeValue) {
        node.nodeValue = next;
        n += 1;
      }
    }
    for (const el of document.querySelectorAll('input, textarea')) {
      if (el.value) {
        const next = apply(el.value);
        if (next !== el.value) {
          el.value = next;
          n += 1;
        }
      }
    }
    return n;
  }, DEMO_PATTERNS);
}

// 会话列表是私有内容重灾区：截图前整块折叠掉，只留插件自身的配置界面。
async function hideSessionList(page) {
  if (RAW) return 0;
  return page.evaluate(() => {
    let n = 0;
    for (const table of document.querySelectorAll('table')) {
      const head = table.querySelector('thead');
      const text = `${table.textContent || ''} ${head?.textContent || ''}`;
      // 表头含「工作目录 / 最后写入」这类列的，就是会话/历史表。
      if (!/工作目录|最后写入|状态/.test(text)) continue;
      const holder = table.closest('div') || table;
      holder.style.maxHeight = '96px';
      holder.style.overflow = 'hidden';
      holder.style.filter = 'blur(3px)';
      n += 1;
    }
    return n;
  });
}

// 覆盖旧图前的守卫：页面必须真的停在插件自己的配置面板上。
// 否则（例如导航选择器随 DSH 改版失效）会把插件列表页甚至会话页存成市场截图，
// 既泄露用户装了哪些插件，也毁掉已有的素材。
async function assertOnPluginPanel(page) {
  const probe = await page.evaluate(() => {
    const text = document.body.innerText || '';
    return {
      // 插件自己的配置面板有这些字段标签；市场详情页只有名称与简介。
      hasPanel: /可执行文件/.test(text) && /默认工作目录|工作目录/.test(text),
      hasPluginList: /已安装插件|插件市场逛一逛/.test(text),
      title: document.title,
    };
  });
  if (probe.hasPanel) return true;
  throw new Error(
    `未走到插件配置面板（标题：${probe.title}，疑似停在插件列表页：${probe.hasPluginList}）：已跳过截图，旧素材未被覆盖`,
  );
}

async function saveShot(page, name) {
  const file = path.join(OUT, name);
  await page.screenshot({ path: file, type: 'jpeg', quality: 85, fullPage: false });
  const kb = Math.round(fs.statSync(file).size / 1024);
  console.log(`saved ${name} (${kb} KB)`);
}

// 首屏可能是配对页：点「申请配对」发起请求，等桌面端批准 / 主界面出现
async function ensurePaired(page) {
  const btn = await clickByText(page, '申请配对', 'button');
  console.log('pair request click ->', btn);
  for (let i = 0; i < 90; i += 1) {
    await sleep(1000);
    const still = await page.evaluate(() =>
      [...document.querySelectorAll('button')].some((b) => /申请配对|继续/.test(b.textContent || '')),
    );
    if (!still) {
      console.log('paired after', i + 1, 's; title:', await page.title());
      return true;
    }
    if ((i + 1) % 10 === 0) console.log('waiting for approval…', i + 1, 's; title:', await page.title());
  }
  console.log('pairing did not complete; title:', await page.title());
  return false;
}

async function main(mode) {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch();
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 1160, deviceScaleFactor: 1 });
  // DSH_TOKEN 存在时走 token 直连，跳过配对批准（无头环境里批准提示可能看不到）。
  const token = process.env.DSH_TOKEN;
  await page.goto(token ? `${GUI_URL}/?token=${encodeURIComponent(token)}` : GUI_URL, { waitUntil: 'networkidle2', timeout: 30000 });
  await sleep(2500);
  console.log('title:', await page.title());
  await ensurePaired(page);
  await sleep(1500);

  if (mode === 'explore') {
    const info = await page.evaluate(() => {
      const out = [];
      for (const n of document.querySelectorAll('button, a, [role="button"], [role="tab"]')) {
        const t = (n.textContent || '').trim().slice(0, 40);
        const aria = n.getAttribute('aria-label') || '';
        const href = n.getAttribute('href') || '';
        if (t || aria || href) out.push(`${n.tagName} text="${t}" aria="${aria}" href="${href}"`);
      }
      return out.slice(0, 90);
    });
    console.log(info.join('\n'));
    await browser.close();
    return;
  }

  // shots：走到插件自己的配置页。
  // 侧栏「插件」入口用 aria-label 定位（DSH 改版后文案按钮会撞车）；
  // 插件卡片标题的 class 名是构建期哈希，只能按 class 子串匹配。
  await page.evaluate(() => {
    for (const b of document.querySelectorAll('button')) {
      if ((b.getAttribute('aria-label') || '').includes('插件')) { b.click(); return true }
    }
    return false
  });
  await sleep(2000);
  const target = await clickByText(page, 'tianque-backend-bridge|天阙后端桥接', 'button[class*="cardTitle"], button');
  console.log('click plugin ->', target);
  await sleep(2000);
  await assertOnPluginPanel(page);

  const masked = await maskPrivacy(page);
  console.log('masked nodes:', masked);
  const hidden = await hideSessionList(page);
  console.log('hidden session tables:', hidden);
  await saveShot(page, 'settings-omp.jpg');

  // 第二个标签页（通用 / OpenCode）
  const tab2 = await clickByText(page, '通用|OpenCode', 'button, [role="tab"], div, span');
  console.log('click tab2 ->', tab2);
  await sleep(900);
  await maskPrivacy(page);
  await hideSessionList(page);
  if (tab2 && /通用|OpenCode/.test(tab2)) await saveShot(page, 'settings-general.jpg');

  await browser.close();
}

main(process.argv[2] || 'shots').catch((err) => {
  console.error('FAILED:', err.message);
  process.exitCode = 1;
});
