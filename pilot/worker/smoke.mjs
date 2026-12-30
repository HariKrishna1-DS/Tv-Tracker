import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const require=createRequire(import.meta.url);
const {_electron:electron,expect}=require('../../gsheet_dashboard/frontend/node_modules/@playwright/test');
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const picture=(page,name)=>page.screenshot({path:fileURLToPath(new URL('../../outputs/Worker-'+name+'.png',import.meta.url)),fullPage:true});
const check=async p=>{
  await expect(p.locator('[data-card] b')).toHaveText(['4','1','3','0','1','0'],{timeout:28000});
  await expect(p.locator('[data-card=all] small')).toHaveText('1 unique order');
  await expect(p.locator('.cl-order')).toHaveCount(4);
};
export async function testDesktop(options){
  const app=await electron.launch({...options,timeout:40000});
  let admin,employee;
  try{
    await expect.poll(()=>app.windows().filter(w=>w.url().includes('user=')).length,{timeout:18000}).toBe(2);
    admin=app.windows().find(w=>w.url().includes('user=1'));
    employee=app.windows().find(w=>w.url().includes('user=2'));
    await expect(employee.getByText('Access pending')).toBeVisible();
    await check(admin);
    await button(admin,'Approve').click();
    await check(employee);
    await button(admin,'Admin Panel').click();
    await expect(employee.getByLabel('Automatic Check Interval')).toBeDisabled();
    await picture(employee,'Clarifications');
    for(const p of [admin,employee]){
      await button(p,'SearchFix').click();
      await expect(p.locator('.sf-sample tbody tr')).toHaveCount(3,{timeout:18000});
      await expect(p.locator('.sf-sample b')).toHaveText(['3','1','1','1']);
    }
    const review=p=>p.getByLabel('Review SF-DEMO-103');
    await review(employee).selectOption('ACCEPTED');
    await expect(review(admin)).toHaveValue('ACCEPTED');
    await expect(admin.locator('.sf-sample b')).toHaveText(['3','2','1','0']);
    await expect(employee.getByRole('switch')).toBeDisabled();
    await admin.getByRole('switch').click();
    await expect(employee.getByRole('switch')).not.toBeChecked();
    await button(employee,'Check now').click();
    await expect(button(admin,'Checking…')).toBeDisabled({timeout:8000});
    await expect(button(admin,'Check now')).toBeEnabled({timeout:24000});
    await expect(review(admin)).toHaveValue('ACCEPTED');
    await expect(admin.getByRole('alert')).toHaveCount(0);
    await picture(admin,'SearchFix');
    await button(admin,'Clarification Orders').click();
    await check(admin);
    await expect(admin.getByRole('switch')).toBeChecked();
    await admin.getByRole('switch').click();
    await expect(admin.getByRole('switch')).not.toBeChecked();
    await button(admin,'Check now').click();
    await expect(button(admin,'Checking…')).toBeDisabled();
    await expect(button(admin,'Check now')).toBeEnabled({timeout:24000});
    await expect(admin.getByRole('alert')).toHaveCount(0);
    await check(admin);
    await button(admin,'Admin Panel').click();
    await button(admin,'Revoke access').click();
    await expect(employee.getByText('Access revoked')).toBeVisible({timeout:10000});
    await expect(employee.locator('.sf-sample')).toHaveCount(0);
    console.log('PASS: both windows, six SLA counts, approval, reviews, headed rescan, independent settings and revocation.');
  }catch(e){
    for(const p of [admin,employee])if(p)console.log((await p.locator('body').innerText({timeout:1200}).catch(()=>'' )).slice(0,650));
    throw e;
  }finally{await app.close();}
}
