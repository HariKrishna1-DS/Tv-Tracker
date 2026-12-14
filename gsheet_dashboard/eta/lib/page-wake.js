// Executed by the extension worker in the same world as its pending command.
// A pulse only rechecks readiness; it never grants approval or clicks a control.
export function wakePage(channel) {
  if (location.origin !== 'https://tv.datatracetitle.com' || !/^pace-wake-[0-9a-f-]{36}$/.test(channel)) return null;
  const detail = { stage: '' };
  document.dispatchEvent(new CustomEvent(channel, { detail }));
  return { stage: typeof detail.stage === 'string' ? detail.stage.slice(0, 200) : '' };
}
