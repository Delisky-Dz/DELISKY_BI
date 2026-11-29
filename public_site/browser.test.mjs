import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const browser=await chromium.launch({channel:'chrome'});
try {
  for(const width of [390,1366]){
    const page=await browser.newPage({viewport:{width,height:850}});
    await page.route('https://challenges.cloudflare.com/**',route=>route.abort());
    for(const lang of ['ar','en']){
      const url='http://127.0.0.1:8787/'+lang+'/';
      for(const route of ['','careers/apply/','careers/success/']){
        const res=await page.goto(url+route);
        assert.equal(res.status(),200);
        assert.equal(await page.locator('html').getAttribute('dir'),lang==='ar'?'rtl':'ltr');
        assert.equal(await page.locator('.login-button').getAttribute('href'),'https://app.delisky-dz.com/');
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1),true);
        assert.ok(await page.locator('link[rel=stylesheet]').evaluate(el=>el.sheet?.cssRules.length>0));
        if (!route) {
          await page.locator('img').evaluateAll(imgs=>Promise.all(imgs.map(im=>{im.loading='eager';return im.decode();})));
        } else if(route.includes('apply')){
          assert.equal(res.headers()['referrer-policy'],'same-origin');
          assert.match(await page.locator('[name=submission_key]').inputValue(),/^[0-9a-f-]{36}$/);
          assert.equal(await page.locator('.cf-turnstile').getAttribute('data-sitekey'),'test-key');
        }
      }
    }
    await page.close();
  }
} finally {await browser.close();}
