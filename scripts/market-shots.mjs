// 市场展示截图工具：启动本地 DSH Web GUI，走到插件设置页，
// 对隐私信息（用户名等）打码后压缩存到 dsh-market/screenshots/。
// 用法：node scripts/market-shots.mjs explore   —— 打印可点击导航结构
//       node scripts/market-shots.mjs shots     —— 截图并落盘
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire('file:///D:/Code/AIPlugins/');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'dsh-market', 'screenshots');
const GUI_URL = process.env.DSH_GUI_URL || 'http://127.0.0.1:3080';

const BROWSERS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch() {
  for (const exe of BROWSERS) {
    if (fs.existsSync(exe)) {
      return puppeteer.launch({
        executablePath: exe,
        headless: 'new',
        // 持久化 profile：配对一次后 cookie 保留，后续运行免再批准
        userDataDir: 'D:\\Code\\AIPlugins\\build\\shots-profile',
        args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,1200'],
      });
    }
  }
  throw new Error('no browser executable found');
}

// 在页面里按文本/aria 找第一个可见可点元素并点击，返回其文本
async function clickByText(page, source, selectors) {
  return page.evaluate((src, sel) => {
    const re = new RegExp(src);
    for (const n of document.querySelectorAll(sel)) {
      const t = (n.textContent || '').trim();
      const aria = n.getAttribute('aria-label') || '';
      if (re.test(t) || re.test(aria)) {
        const r = n.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          n.click();
          return t.slice(0, 60) || aria;
        }
      }
    }
    return null;
  }, source, selectors);
}

// 把用户名等隐私串替换掉（文本节点 + 输入框值）
async function maskPrivacy(page) {
  return page.evaluate(() => {
    let n = 0;
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walk.nextNode())) {
      if (node.nodeValue && node.nodeValue.includes('ganah')) {
        node.nodeValue = node.nodeValue.replaceAll('ganah', '***');
        n += 1;
      }
    }
    for (const el of document.querySelectorAll('input, textarea')) {
      if (el.value && el.value.includes('ganah')) {
        el.value = el.value.replaceAll('ganah', '***');
        n += 1;
      }
    }
    return n;
  });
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

  // shots：尝试走到插件设置页
  const opened = await clickByText(page, '设置|Settings', 'button, a, [role="button"]');
  console.log('click settings ->', opened);
  await sleep(1200);
  const plugins = await clickByText(page, '插件|Plugins', 'button, a, [role="button"], [role="tab"]');
  console.log('click plugins ->', plugins);
  await sleep(1200);
  const target = await clickByText(page, 'tianque|backend-bridge|天阙', 'button, a, [role="button"], li, div, span');
  console.log('click plugin ->', target);
  await sleep(1500);

  const masked = await maskPrivacy(page);
  console.log('masked nodes:', masked);
  await saveShot(page, 'settings-omp.jpg');

  // 第二个标签页（通用 / OpenCode）
  const tab2 = await clickByText(page, '通用|OpenCode', 'button, [role="tab"], div, span');
  console.log('click tab2 ->', tab2);
  await sleep(900);
  await maskPrivacy(page);
  if (tab2 && /通用|OpenCode/.test(tab2)) await saveShot(page, 'settings-general.jpg');

  await browser.close();
}

main(process.argv[2] || 'shots').catch((err) => {
  console.error('FAILED:', err.message);
  process.exitCode = 1;
});
