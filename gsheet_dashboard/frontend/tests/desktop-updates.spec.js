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
async function openEtaWorkspace(page, writesEnabled, { mode = 'sla', configure, handle } = {}) {
  await setup(page);
  await page.getByRole('dialog', {name: 'Connections & settings'}).getByRole('button', {name: 'Close dialog'}).click();
  let review = await page.evaluate(async ({ enabled, mode }) => {
    const {demoState} = await import('/eta/lib/demo.js');
    const state = await demoState(mode);
    return {...state, demo: false, writesEnabled: enabled, revision: 1};
  }, {enabled:writesEnabled,mode});
  if (configure) review = configure(review);
  await page.route('**/api/desktop/eta', async route => {
    const message = route.request().postDataJSON(), {type,clientVersion} = message;
    const read = ['state', 'compatibility', 'preferences', 'updates-check'].includes(type);
    if (!read) {
      expect(handle).toBeDefined();
      review = await handle(review,message);
    }
    const data = type === 'state' || !read ? review : {};
    await route.fulfill({json: {ok: true, build: clientVersion, protocol: 1, data}});
  });
  await page.getByRole('button', {name: 'SLA/ETA Update', exact: true}).first().click();
  const eta = page.frameLocator('iframe[title="SLA/ETA Update"]');
  if (writesEnabled) await expect(eta.locator('#live-mode')).toBeVisible();
  else await expect(eta.locator('#read-only')).toBeVisible();
  return eta;
}
async function openEtaReview(page, writesEnabled) {
  const eta = await openEtaWorkspace(page, writesEnabled);
  if (writesEnabled) {
    await eta.locator('#order-list input[type="checkbox"]:enabled').first().check();
  }
  const reviewButton=eta.locator('#review-batch');
  await expect(reviewButton).toHaveText(/Review \d+ updates?/);
  await reviewButton.click();
  return eta;
}

test('scan report is a page with an explicit export and no batch controls', async ({page}) => {
  const eta = await openEtaWorkspace(page, true);
  await eta.getByRole('button', {name:'Scan report',exact:true}).click();
  await expect(eta.getByRole('heading', {name:'Online scan report'})).toBeVisible();
  await expect(eta.getByRole('button', {name:'Download scan report'})).toBeVisible();
  await expect(eta.locator('#report-list tr').first()).toBeVisible();
  await expect(eta.getByRole('button', {name:'Upload edited workbook'})).toBeHidden();
  await expect(eta.locator('#approval')).toBeHidden();
  await expect(page.getByRole('complementary', {name:'Workspace activity'})).toHaveCount(0);
  await eta.locator('#report-search').fill('no matching sample product');
  await expect(eta.locator('#report-range')).toHaveText('0 products');
  await expect(eta.locator('#report-download-count')).toHaveText(/\d+ products? in the Excel export/);
});

test('Ground review shows distinct actions and preserves the correction when TitleVision changes', async ({page}) => {
  const {etaFields} = await import('../../eta/lib/eta.js');
  let baseline, approvalRequests = 0;
  const comment = 'Please use the revised ETA from this review.';
  const eta = await openEtaWorkspace(page,true,{
    mode:'ground',
    configure(state) {
      const [current,pending,stale] = state.rows;
      const reminder = {eta:current.plan.target,comment:'Original reminder comment.',related:current.plan.related,workflowId:current.plan.workflow.external_id,canResolve:true};
      baseline = {...current.plan,action:'correction',reconcile_reminder:true,correction_original_comment:reminder.comment,comment:reminder.comment,reminder_review:reminder};
      return {...state, rows:[
        {...current,plan:null,status:'Needs review',reminder_review:reminder,detail:'Queue comment is blank.'},
        {...pending,plan:null,status:'Needs review',saved_update:{key:'pending-fixture',verificationPending:true},detail:'Previous send is unconfirmed.'},
        {...stale,plan:{...stale.plan,scanned_at:0},detail:'Scan is out of date.'},
      ]};
    },
    handle(state,message) {
      const [row,...rest] = state.rows;
      const update = plan => ({...state,revision:state.revision+1,rows:[{...row,plan,status:'Proposed'},...rest]});
      if (message.type === 'prepare-manual') return update(baseline);
      if (message.type === 'refresh-correction') {
        const currentComment = 'Reminder comment refreshed in the editor.';
        baseline = {...baseline,comment:currentComment,correction_original_comment:currentComment,
          reminder_review:{...baseline.reminder_review,comment:currentComment}};
        return {...update(baseline),refreshedCorrection:row.id};
      }
      if (message.type === 'draft-eta') {
        expect(message.comment).toBe(comment);
        return update({...baseline,comment:message.comment,comment_review:{type:'manual'},eta_review:etaFields(baseline.target)});
      }
      expect(message.type).toBe('apply');
      expect(message.approved).toEqual([{id:row.id}]);
      if (++approvalRequests === 2) {
        return {...state,revision:state.revision+1,refreshedCorrection:undefined,
          rows:[{...row,plan:null,status:'Saved',saved_update:{eta:row.plan.target,comment}},...rest]};
      }
      const reminder_review = {...baseline.reminder_review,comment:'Refreshed reminder comment.'};
      return {...update({...row.plan,reminder_review}),refreshedCorrection:row.id};
    },
  });
  await eta.getByRole('button',{name:'Needs review 3',exact:true}).click();
  await expect(eta.getByText('From TitleVision reminder',{exact:true})).toBeVisible();
  await expect(eta.getByRole('button',{name:'Check saved result',exact:true})).toBeVisible();
  await expect(eta.getByRole('button',{name:/Refresh order TPS-DEMO/})).toBeVisible();
  await eta.getByRole('button',{name:/Resolve in Tracker for/}).click();
  await expect(eta.getByRole('heading',{name:'Resolve in Tracker'})).toBeVisible();
  await expect(eta.getByRole('button',{name:'Keep existing ETA'})).toBeEnabled();
  await eta.getByLabel('New comment',{exact:true}).fill(comment);
  await expect(eta.getByRole('button',{name:'Keep existing ETA'})).toBeDisabled();
  await eta.getByRole('button',{name:'Refresh reminder',exact:true}).click();
  await expect(eta.locator('#draft-context')).toContainText('Reminder comment refreshed in the editor.');
  await expect(eta.getByLabel('New comment',{exact:true})).toHaveValue(comment);
  await eta.getByRole('button',{name:'Review correction',exact:true}).click();
  await expect(eta.locator('#batch-list')).toContainText('Reminder comment refreshed in the editor.');
  await expect(eta.locator('#batch-list')).toContainText(comment);
  await eta.locator('#approval').check();
  await eta.locator('#apply').click();
  await expect(eta.locator('#correction-refresh-note')).toBeVisible();
  await expect(eta.locator('#batch-list')).toContainText('Refreshed reminder comment.');
  await expect(eta.locator('#batch-list')).toContainText(comment);
  await expect(eta.locator('#apply')).toBeDisabled();
  await eta.getByRole('button',{name:'Review refreshed details'}).click();
  await expect(eta.locator('#approval')).toBeEnabled();
  await expect(eta.locator('#approval')).not.toBeChecked();
  await expect(eta.locator('#apply')).toBeDisabled();
  await eta.locator('#approval').check();
  await eta.locator('#apply').click();
  await expect(eta.locator('#batch-dialog')).toBeHidden();
  await eta.locator('#filter').selectOption('all');
  const saved = eta.locator('#order-list tr').filter({hasText:'TPS-DEMO-1042'});
  await expect(saved).toContainText(comment);
  await expect(saved.getByRole('button',{name:/Resolve in Tracker/})).toHaveCount(0);
});

test('editing leaves selection alone and hidden selections are visible in the footer', async ({page}) => {
  await page.setViewportSize({width:1100,height:720});
  const eta = await openEtaWorkspace(page,true);
  const order = eta.locator('#order-list tr').first();
  const included = order.getByRole('checkbox');
  await expect(included).not.toBeChecked();
  await order.getByRole('button', {name:/Edit draft/}).click();
  await expect(eta.locator('#draft-pane')).toBeVisible();
  await expect(eta.locator('#approval')).toBeHidden();
  await eta.getByRole('button', {name:'Back to queue',exact:true}).click();
  await expect(included).not.toBeChecked();
  await included.check();
  await eta.locator('#search').fill('no matching sample product');
  await expect(eta.locator('#selection-count')).toHaveText('1 selected · 1 off this page');
  await eta.getByRole('button', {name:'View selected',exact:true}).click();
  await expect(included).toBeChecked();
  await eta.getByRole('button', {name:'Clear',exact:true}).click();
  await expect(eta.locator('#review-batch')).toBeDisabled();
});

test('a read-only ETA review explains the lock and links to the setting without changing the review', async ({page}) => {
  const eta = await openEtaReview(page, false);
  await expect(eta.locator('#approval')).toBeDisabled();
  await expect(eta.locator('#apply')).toBeDisabled();
  await eta.locator('#review-live-settings').click();
  const settings = page.getByRole('dialog', {name: 'Connections & settings'});
  const permission = settings.getByRole('checkbox', {name: 'Allow reviewed SLA/ETA updates'});
  await expect(permission).toBeFocused();
  await expect(permission).not.toBeChecked();
  await settings.getByRole('button', {name: 'Close dialog'}).click();
  await expect(eta.locator('#batch-dialog')).toBeVisible();
  await expect(eta.locator('#approval')).toBeDisabled();
});

test('leaving the ETA editor returns to the live approval checkbox', async ({page}) => {
  const eta = await openEtaReview(page, true);
  const approval = eta.locator('#approval');
  const pencil = eta.locator('#batch-list .review-edit-button').first();
  await expect(approval).toBeEnabled();
  await pencil.click();
  await expect(approval).toBeHidden();
  await expect(eta.locator('#apply')).toBeHidden();
  await expect(eta.getByRole('button', {name: 'Save draft'})).toBeDisabled();
  await eta.getByRole('button', {name: 'Back to review'}).click();
  await expect(approval).toBeEnabled();
  await pencil.click();
  await eta.getByLabel('ETA comment', {exact: true}).fill('Simulated edit to discard.');
  await expect(eta.getByRole('button', {name: 'Save draft'})).toBeEnabled();
  await eta.getByRole('button', {name: 'Discard edit'}).click();
  await expect(eta.getByText('Simulated edit to discard.', {exact: true})).toHaveCount(0);
  await approval.check();
  await expect(eta.locator('#apply')).toBeEnabled();
});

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

test('background update discovery appears at the top right and opens the update panel',async({page},testInfo)=>{
  await setup(page);
  await page.getByRole('button',{name:'Close dialog',exact:true}).click();
  const notice=page.locator('.release-notice button');
  await expect(notice).toHaveCount(0);
  await page.evaluate(()=>window.emitUpdate({status:'available',version:'2.4.2',message:'Version 2.4.2 is available.'}));
  await expect(notice).toHaveAccessibleName('New version v2.4.2');
  for (const width of [1920,1280,768]) {
    await page.setViewportSize({width,height:900});
    const box=await notice.boundingBox();
    const quick=await page.getByRole('button',{name:'Quick actions',exact:true}).boundingBox();
    const settings=await page.getByRole('button',{name:'Settings',exact:true}).boundingBox();
    expect(box.x+box.width).toBeCloseTo(settings.x+settings.width,0);
    expect(box.y+box.height).toBeLessThanOrEqual(quick.y);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x+box.width).toBeLessThanOrEqual(width);
    if(width===1920) await page.locator('.topbar-actions').screenshot({path:testInfo.outputPath('release-notice.png')});
  }
  await notice.click();
  await expect(page.getByRole('button',{name:'Download 2.4.2',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual([]);
  await page.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.evaluate(()=>window.emitUpdate({status:'downloading',percent:52}));
  await expect(notice).toHaveText('Downloading v2.4.2 · 52%');
  await page.evaluate(()=>window.emitUpdate({status:'downloaded',percent:100}));
  await expect(notice).toHaveText('v2.4.2 ready to install');
  await notice.click();
  await expect(page.getByRole('button',{name:'Install & open 2.4.2',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>window.updateCalls)).toEqual([]);
});

test('Reinstall downloads a newer same-version build and asks before installing',async({page})=>{
  await setup(page);
  const button=page.getByRole('button',{name:'Reinstall',exact:true});
  await expect(button).toHaveCount(0);
  await page.evaluate(()=>window.emitUpdate({status:'available',version:'2.2.0',reupdate:true}));
  await expect(page.locator('.release-notice button')).toHaveText('New build of v2.2.0');
  await expect(button).toBeVisible();
  await page.evaluate(()=>window.emitUpdate({status:'current',version:'',reupdate:false}));
  await expect(page.locator('.release-notice')).toHaveCount(0);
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
