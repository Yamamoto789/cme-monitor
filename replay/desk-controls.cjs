// Use the same disclosure controls as a user. The baseline build used by the
// benchmark also works because its controls are already visible.
const triggers={
  liveToggle:'feedButton',liveEdge:'reviewButton',back:'reviewButton',play:'reviewButton',
  jointOpen:'auditButton',signalAudit:'auditButton'
};
module.exports=async function clickDeskControl(page,id){
  if(triggers[id]==='auditButton'&&!await page.isVisible('#'+id)&&!await page.isVisible('#auditButton')&&await page.isVisible('#mobileLevels'))
    await page.click('#mobileLevels');
  if(!await page.isVisible('#'+id))await page.click('#'+triggers[id]);
  await page.click('#'+id);
  if(id==='liveToggle'&&await page.isVisible('#feedMenu'))await page.keyboard.press('Escape');
};
