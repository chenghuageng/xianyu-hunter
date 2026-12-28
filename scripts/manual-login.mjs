// Explicit, interactive entry point. Monitor runs never open a login or chat page.
import { getBrowserContext, closeBrowser } from '../lib/browser.mjs';
try {
  const ctx=await getBrowserContext({manual:true});
  const page=ctx.pages()[0] || await ctx.newPage();
  await page.goto('https://www.goofish.com/',{waitUntil:'domcontentloaded'});
  console.log('请在浏览器内自行登录。关闭浏览器结束。此操作不会启用自动搜索或发送。');
  await new Promise(resolve=>ctx.once('close',resolve));
} catch {
  console.error('未能打开手动登录窗口。请检查网络、Chromium 安装情况，并确认没有启用 TEST_MODE。');
  await closeBrowser(); process.exitCode=1;
}
