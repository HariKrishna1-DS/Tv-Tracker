import {test, expect} from '@playwright/test';

const empty={previews:[],job:{running:false,stage:'Ready'},schedule:{enabled:false,times:['09:00']},capabilities:{desktop:true,google_configured:false}};
test('first run has a keyboard-accessible setup dialog',async({page})=>{
  await page.addInitScript(()=>{window.desktop={getSettings:async()=>({spreadsheetId:'',queueUrl:'https://tv.datatracetitle.com/Queues.aspx',fullTrackerTitle:'Full',remainingTrackerTitle:'Remaining',username:'',passwordSet:false,serviceAccountEmail:'',googleConfigured:false,browserPath:'',browserDetected:true,closeToTray:true,startAtLogin:false}),onCommand:()=>()=>{},discardSettings:async()=>{}};});
  await page.route('**/api/**',route=>route.fulfill({status:new URL(route.request().url()).pathname==='/api/state'?200:502,json:new URL(route.request().url()).pathname==='/api/state'?empty:{error:'Connect Sheets'}}));
  await page.goto('/');
  await expect(page.locator('.workspace[data-view="sla"] .workspace-context .page-actions')).toBeVisible();
  await page.keyboard.press('Control+k');
  await page.getByLabel('Find an action').fill('connections');
  await page.getByLabel('Find an action').press('Enter');
  await expect(page.getByRole('heading',{name:'Connections & settings'})).toBeVisible();
  await expect(page.getByLabel('Username')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading',{name:'Connections & settings'})).toHaveCount(0);
});

test('first-time users can save TitleVision credentials and extract a local queue',async({page})=>{
  await page.addInitScript(()=>{
    window.desktop={
      getSettings:async()=>({spreadsheetId:'',queueUrl:'https://tv.datatracetitle.com/Queues.aspx?qid=23656',
        fullTrackerTitle:'Full',remainingTrackerTitle:'Remaining',username:sessionStorage.getItem('fixtureUsername')||'',
        passwordSet:sessionStorage.getItem('fixtureUsername')!==null,serviceAccountEmail:'',googleConfigured:false,
        browserPath:'',browserDetected:true,closeToTray:true,startAtLogin:false}),
      saveSettings:async({username,password,spreadsheetId,serviceAccountEmail})=>{
        window.savedCaptureSettings={username,password,spreadsheetId,serviceAccountEmail};
        sessionStorage.setItem('fixtureUsername',username);
      },
      onCommand:()=>()=>{},discardSettings:async()=>{},
    };
  });
  const preview={id:1,name:'preview1',source:'TitleVision',created:'2026-12-15T06:00:00Z',row_count:1};
  let connected=false, extractCalls=0;
  await page.route('**/api/**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/state')return route.fulfill({json:{...empty,
      capabilities:{...empty.capabilities,titlevision_configured:connected},
      ...(extractCalls?{previews:[preview],pending_sync:1,job:{running:false,stage:'Finished',run_id:1,
        result:{action:'extract',preview_name:'preview1',rows:1,saved_locally:true}}}:{})}});
    if(path==='/api/extract'){
      extractCalls++;
      return route.fulfill({status:202,json:{accepted:true}});
    }
    if(path==='/api/sheet-sync')return route.fulfill({json:{enabled:false}});
    if(path==='/api/previews/1')return route.fulfill({json:{...preview,columns:['Order Number'],rows:[{'Order Number':'TV-101'}]}});
    return route.fulfill({status:502,json:{error:'Google Sheets is optional'}});
  });
  await page.goto('/');
  await expect(page.getByRole('button',{name:'Set up TitleVision'})).toBeVisible();
  await page.getByRole('button',{name:'Extract Queue',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Connections & settings'});
  await expect(dialog.getByLabel('Username')).toBeFocused();
  await expect(dialog.getByText('You can leave these fields blank for queue extraction.',{exact:false})).toBeVisible();
  expect(extractCalls).toBe(0);
  await dialog.getByLabel('Username').fill('fixture-user');
  await dialog.getByLabel('Password').fill('fixture-password');
  await dialog.getByRole('button',{name:'Save settings'}).click();
  await expect(dialog.getByText('Settings saved. Reopening your workspace…')).toBeVisible();
  expect(await page.evaluate(()=>window.savedCaptureSettings)).toEqual({username:'fixture-user',
    password:'fixture-password',spreadsheetId:'',serviceAccountEmail:''});
  connected=true;
  await page.reload();
  await page.getByRole('button',{name:'Extract Queue',exact:true}).click();
  await expect(page.getByText('preview1 saved locally · 1 row',{exact:true})).toBeVisible();
  await expect(page.getByRole('switch',{name:'Sheet_sync Off'})).toHaveAttribute('aria-checked','false');
  await page.getByRole('button',{name:'Captures',exact:true}).click();
  await page.getByRole('button',{name:'Open capture',exact:true}).click();
  await expect(page.getByRole('cell',{name:'TV-101',exact:true})).toBeVisible();
  expect(extractCalls).toBe(1);
});

test('cached production is explicitly marked offline',async({page})=>{
  const frame={columns:['Order Number','Product','Status'],rows:[{'Order Number':'CACHED-ONLY',Product:'Full Title',Status:'Search In Progress'}]};
  await page.route('**/api/**',route=>route.fulfill({json:new URL(route.request().url()).pathname==='/api/state'?empty:{mode:'tracker',offline:true,updated_at:'2026-10-01T12:00:00Z',sheets:{Overview:frame,'Full Title':frame,'Remaining Products':{columns:frame.columns,rows:[]},Changes:{columns:[],rows:[]}}}}));
  await page.goto('/');
  await expect(page.getByText('Viewing a saved Google Sheets copy')).toBeVisible();
  await expect(page.getByText('Google Sheets connected',{exact:false})).toHaveCount(0);
  await page.getByRole('button',{name:'Data Sheets',exact:true}).click();
  await expect(page.getByRole('button',{name:'Open order CACHED-ONLY',exact:true})).toBeVisible();
});

test('large local captures remain paginated and searchable',async({page},testInfo)=>{
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const rows=Array.from({length:25000},(_,index)=>({'Order Number':`ORDER-${String(index).padStart(5,'0')}`,Product:'Full Title',Status:'Search In Progress'}));
  const preview={id:1,name:'preview1',source:'Test fixture',created:'2026-10-02T03:00:00Z',row_count:rows.length};
  await page.route('**/api/**',route=>{
    const routePath=new URL(route.request().url()).pathname;
    return route.fulfill({status:routePath==='/api/live-sheets'?502:200,json:routePath==='/api/state'?{...empty,previews:[preview]}:routePath==='/api/previews/1'?{...preview,columns:Object.keys(rows[0]),rows}:{error:'Offline'}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Captures',exact:true}).click();
  await expect(page.getByRole('cell',{name:'ORDER-00000',exact:true})).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(50);
  const started=Date.now();
  await page.getByRole('textbox',{name:'Search rows'}).fill('ORDER-24999');
  await expect(page.getByRole('cell',{name:'ORDER-24999',exact:true})).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await testInfo.attach('search-performance',{body:JSON.stringify({rows:25000,searchMs:Date.now()-started}),contentType:'application/json'});
  expect(errors).toEqual([]);
  await page.setViewportSize({width:1024,height:768});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});
