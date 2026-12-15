import {randomUUID} from 'node:crypto';
import puppeteer from 'puppeteer-core';

export async function launchSearchFixBrowser(executablePath, extraArgs=[]) {
  // Start full Chrome without its normal startup window. The first window
  // is created as minimized and inactive before any TitleVision navigation.
  const browser=await puppeteer.launch({
    executablePath,headless:false,defaultViewport:null,waitForInitialPage:false,
    ignoreDefaultArgs:['about:blank'],timeout:60000,
    args:['--no-startup-window','--disable-background-timer-throttling',
      '--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows',...extraArgs],
  });
  try {
    if((await browser.pages()).length) throw Error('Chrome opened an unexpected startup tab.');
    const session=await browser.target().createCDPSession();
    try {
      const url='about:blank#'+randomUUID();
      await session.send('Target.createTarget',{url,newWindow:true,background:true,windowState:'minimized'});
      const target=await browser.waitForTarget(item=>item.url()===url,{timeout:15000});
      const page=await target.page();
      const windowId=await page.windowId();
      if((await browser.getWindowBounds(windowId)).windowState!=='minimized') {
        await browser.setWindowBounds(windowId,{windowState:'minimized'});
        if((await browser.getWindowBounds(windowId)).windowState!=='minimized')
          throw Error('Chrome did not minimize its SearchFix window.');
      }
      return {browser,page};
    } finally {
      await session.detach();
    }
  } catch (error) {
    await browser.close().catch(()=>{});
    throw error;
  }
}
