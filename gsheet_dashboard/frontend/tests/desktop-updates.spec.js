import {test, expect} from '@playwright/test';

async function setup(page, running=false) {
  await page.addInitScript(()=>{
    const listeners=new Set();
    window.updateCalls=[];
    let state={status:'idle',currentVersion:'2.2.0',version:'',message:'Check for a new Windows release.',percent:0};
    const send=value=>{state={...state,...value};for(const listener of listeners)listener(state);return state;};
    window.emitUpdate=send;
    window.desktop={
      getSettings:async()=>({spreadsheetId:'',queueUrl:'https://tv.datatracetitle.com/Queues.aspx',fullTrackerTitle:'Full',remainingTrackerTitle:'Remaining',username:'',passwordSet:false,serviceAccountEmail:'',googleConfigured:false,browserPath:'',browserDetected:true,closeToTray:true,startAtLogin:false}),
      discardSettings:async()=>{},onCommand:()=>()=>{},getUpdateState:async()=>state,
      onUpdateState:callback=>{listeners.add(callback);return()=>{listeners.delete(callback);};},
      checkForUpdates:async()=>{window.updateCalls.push('check');return send({status:'available',version:'2.3.0',message:'Version 2.3.0 is available.'});},
      downloadUpdate:async()=>{window.updateCalls.push('download');send({status:'downloading',percent:50,message:'Downloading update…'});await new Promise(resolve=>setTimeout(resolve,200));return send({status:'downloaded',percent:100,message:'Update ready. Restart when your work is finished.'});},
      installUpdate:async()=>{window.updateCalls.push('install');return send({status:'installing',message:'Closing Tv Tracker to install the update…'});},
    };
  });
  await page.route('**/api/**',route=>route.fulfill({status:new URL(route.request().url()).pathname==='/api/state'?200:502,json:new URL(route.request().url()).pathname==='/api/state'?{previews:[],job:{running,stage:running?'Syncing':'Ready'},schedule:{enabled:false,times:['09:00']},capabilities:{desktop:true,google_configured:false}}:{error:'Offline'}}));
  await page.goto('/');
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.getByRole('tab',{name:'Updates',exact:true}).click();
}
test('check, download, and installation are three explicit user choices',async({page})=>{
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await setup(page);
  await expect(page.getByText('Installed version 2.2.0.',{exact:false})).toBeVisible();
  await page.getByRole('button',{name:'Check for updates',exact:true}).click();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual(['check']);
  await page.getByRole('button',{name:'Download 2.3.0',exact:true}).click();
  await expect(page.getByRole('button',{name:'Install & open 2.3.0',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual(['check','download']);
  await page.getByRole('button',{name:'Install & open 2.3.0',exact:true}).click();
  await expect(page.getByText('Closing Tv Tracker to install the update…',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual(['check','download','install']);
  expect(errors).toEqual([]);
});

test('background update discovery appears outside settings and opens the update panel',async({page})=>{
  await setup(page);
  await page.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.evaluate(()=>window.emitUpdate({status:'available',version:'2.4.2',message:'Version 2.4.2 is available.'}));
  await page.getByRole('button',{name:'Version 2.4.2 available',exact:true}).click();
  await expect(page.getByRole('button',{name:'Download 2.4.2',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual([]);
});

test('Reinstall downloads a newer same-version build and asks before installing',async({page})=>{
  await setup(page);
  const button=page.getByRole('button',{name:'Reinstall',exact:true});
  await expect(button).toHaveCount(0);
  await page.evaluate(()=>window.emitUpdate({status:'available',version:'2.2.0',reupdate:true}));
  await expect(button).toBeVisible();
  await page.evaluate(()=>window.emitUpdate({status:'current',version:'',reupdate:false}));
  await expect(button).toHaveCount(0);
  await page.evaluate(()=>window.emitUpdate({status:'available',version:'2.2.0',reupdate:true}));
  await button.click();
  const confirm=page.getByRole('button',{name:'Reinstall & open 2.2.0',exact:true});
  await expect(confirm).toBeEnabled();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual(['download']);
  await confirm.click();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual(['download','install']);
});

test('locked connections keep settings and updates accessible',async({page})=>{
  await setup(page);
  await page.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.evaluate(()=>{
    const get=window.desktop.getSettings;
    window.desktop.getSettings=async()=>({...await get(),connectionRecovery:{status:'locked',message:'Saved connections could not be unlocked. Your captures and original settings are preserved.'}});
  });
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('original settings are preserved');
  await page.getByRole('tab',{name:'Updates',exact:true}).click();
  await expect(page.getByRole('button',{name:'Check for updates',exact:true})).toBeEnabled();
});
test('active sync disables the restart action',async({page})=>{
  await setup(page,true);
  await page.getByRole('button',{name:'Check for updates',exact:true}).click();
  await page.getByRole('button',{name:'Download 2.3.0',exact:true}).click();
  await expect(page.getByRole('button',{name:'Install & open 2.3.0',exact:true})).toBeDisabled();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual(['check','download']);
});

test('turning on Sheet Sync opens optional Google Sheets setup for a new workspace',async({page})=>{
  await setup(page);
  await page.getByRole('button',{name:'Close dialog',exact:true}).click();
  const sheetSync=page.getByRole('switch',{name:'Sheet_sync Off',exact:true});
  await sheetSync.click();
  const dialog=page.getByRole('dialog',{name:'Connections & settings'});
  await expect(dialog.getByText('Optional for local use')).toBeVisible();
  await expect(dialog.getByText('Set up Google Sheets to turn on Sheet Sync.',{exact:false})).toBeVisible();
  await expect(dialog.getByLabel('Spreadsheet URL or ID')).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Upload JSON key'})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Save settings'})).toBeEnabled();
  await dialog.getByRole('button',{name:'Close dialog'}).click();
  await expect(sheetSync).toHaveAttribute('aria-checked','false');
});

test('service-account removal can be undone and is sent only when settings are saved',async({page})=>{
  await setup(page);
  await page.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.evaluate(()=>{
    const original=window.desktop.getSettings;
    window.desktop.getSettings=async()=>({...await original(),
      spreadsheetId:'a'.repeat(30),googleConfigured:true,serviceAccountEmail:'fixture@example.iam.gserviceaccount.com'});
    window.desktop.saveSettings=async value=>{window.updateCalls.push(value.clearServiceAccount===true);};
  });
  const settings=page.getByRole('button',{name:'Settings',exact:true});
  await settings.click();
  const dialog=page.getByRole('dialog',{name:'Connections & settings'});
  await dialog.getByRole('button',{name:'Remove key',exact:true}).click();
  await expect(dialog.getByText('Key will be removed when you save.',{exact:false})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Test saved Google Sheets connection'})).toBeDisabled();
  await dialog.getByRole('button',{name:'Undo removal'}).click();
  await expect(dialog.getByRole('button',{name:'Test saved Google Sheets connection'})).toBeEnabled();
  await dialog.getByRole('button',{name:'Remove key',exact:true}).click();
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual([]);
  await settings.click();
  await expect(dialog.getByRole('button',{name:'Replace key'})).toBeVisible();
  await dialog.getByRole('button',{name:'Remove key',exact:true}).click();
  await dialog.getByRole('button',{name:'Save settings'}).click();
  await expect.poll(()=>page.evaluate(()=>window.updateCalls)).toEqual([true]);
});
