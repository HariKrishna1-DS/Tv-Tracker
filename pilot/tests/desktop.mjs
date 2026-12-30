import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {mkdirSync} from 'node:fs';
const require=createRequire(import.meta.url);
const {_electron:electron,expect}=require('../../gsheet_dashboard/frontend/node_modules/@playwright/test');
const executablePath=require('../../desktop/node_modules/electron');
const env={...process.env};
delete env.ELECTRON_RUN_AS_NODE;
const cloud=process.argv.includes('--cloud-pilot');
const paired=!cloud && process.argv.includes('--two-users');
const args=[fileURLToPath(new URL('../main.mjs',import.meta.url)),...(cloud?['--cloud-pilot']:paired?['--two-users']:[])];
const app=await electron.launch({executablePath,args,env,timeout:30000});
app.process().stderr.on('data',b=>console.log(String(b).slice(0,350)));
const button=(page,name)=>page.getByRole('button',{name,exact:true});
async function check(page){
  await expect(page.locator('[data-card] b')).toHaveText(['4','1','3','0','1','0'],{timeout:22000});
  await expect(page.locator('[data-card=all] small')).toHaveText('1 unique order');
  await expect(page.locator('.cl-order')).toHaveCount(4);
  await expect(button(page,'Check now')).toBeEnabled();
}
const guide=fileURLToPath(new URL('../guide/',import.meta.url));
async function picture(page,name){
  if(!paired)return;
  mkdirSync(guide,{recursive:true});
  await page.screenshot({path:guide+name+'.png',fullPage:true});
}
let first,second;
try{
  first=await app.firstWindow({timeout:18000});
  if(paired){
    await expect.poll(()=>app.windows().length,{timeout:15000}).toBe(2);
    for(const page of app.windows()){
      await page.locator('.title').waitFor({timeout:12000});
      if(new URL(page.url()).searchParams.get('user')==='1')first=page;
      else second=page;
    }
    await expect(first.locator('header')).toContainText('User 1 · Super Admin');
    await expect(second.locator('header')).toContainText('User 2 · pending');
    await expect(second.locator('.cl-order')).toHaveCount(0);
  }
  first.on('pageerror',e=>console.log(e.message));
  if(cloud){
    await first.locator('.access,.cl-controls').first().waitFor();
    if(await button(first,'Request access').isVisible())await button(first,'Request access').click();
  }
  await check(first);
  const folder=fileURLToPath(new URL('../../outputs/',import.meta.url));
  mkdirSync(folder,{recursive:true});
  if(!paired)await first.screenshot({path:folder+'TV-Tracker-shared-pilot.png',fullPage:true});
  await picture(first,'01-admin');
  if(paired){
    await button(first,'Switch to User 2').click();
    await picture(second,'02-pending');
    await button(second,'Switch to User 1').click();
  }
  await first.locator('.cl-order').first().click();
  await expect(first.locator('.cl-detail')).toContainText('Reviewer 4');
  console.log('All six KPI counts, unique orders and request details verified');
  if(!cloud){
    if(!paired){
      const open=app.waitForEvent('window');
      await button(first,'Open test profile').click();
      second=await open;
      await button(first,'Admin Panel').click();
    }
    await expect(second.getByText('Access pending')).toBeVisible();
    await button(first,'Approve').click();
    await check(second);
    await picture(second,'03-employee');
    await expect(second.getByLabel('Automatic Check Interval')).toBeDisabled();
    await expect(button(second,'Admin Panel')).toHaveCount(0);
    await button(first,'Admin Panel').click();
    await first.getByRole('switch').click();
    await expect(second.getByRole('switch')).not.toBeChecked();
    await button(second,'Check now').click();
    await expect(button(first,'Checking…')).toBeDisabled();
    await expect(button(second,'Checking…')).toBeDisabled();
    await picture(first,'04-checking');
    await expect(button(first,'Check now')).toBeEnabled({timeout:20000});
    await check(first);
    await check(second);
    await expect(second.locator('.cl-schedule')).toHaveText(await first.locator('.cl-schedule').textContent());
    if(paired){
      await second.locator('.cl-order').first().click();
      await expect(second.locator('.cl-detail')).toContainText('Reviewer 4');
      await picture(second,'05-result');
      await button(first,'Admin Panel').click();
      await button(first,'Revoke access').click();
      await expect(second.getByText('Access revoked')).toBeVisible({timeout:6500});
      await expect(second.locator('.cl-order')).toHaveCount(0);
    }
    console.log('Second profile approval, employee permissions, visible run and shared check lock verified');
  }
} catch(e){
  if(first)console.log((await first.locator('body').innerText({timeout:1500}).catch(()=>'' )).slice(0,650));
  throw e;
}finally{await app.close();}
