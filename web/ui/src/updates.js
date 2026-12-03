import { ask, dialogOpen } from './dialog.js';
import { t as uiText } from './i18n.js';
import { invoke } from './ipc.js';
import { el, toast } from './util.js';
import { writeClip } from './comments.js';

const updateErrors = {
  unsupported: 'update.unsupported',
  disabled: 'update.disabled',
  busy: 'update.busy',
  network: 'update.network',
  invalidSignature: 'update.invalid-signature',
  invalidPackage: 'update.invalid-package',
  checkAgain: 'update.check-again',
  saveFirst: 'update.save-first',
  installFailed: 'update.install-failed',
  gitHubLogin: 'update.github-login-error',
};

let offering = false;

export async function checkForUpdate() {
  toast(uiText('update.checking'));
  try {
    const offer = await invoke('check_update');
    if (offer) await offerUpdate(offer);
    else toast(uiText('update.current'));
  } catch (e) {
    toast(uiText(updateErrors[e] || 'update.network'), { error: true, ms: 7000 });
  }
}

export async function offerUpdate(offer, automatic = false) {
  if (offering) return;
  if (automatic && dialogOpen()) {
    toast(uiText('update.available-later', offer.version), { ms: 7000 });
    return;
  }
  offering = true;
  try {
    const result = await ask({
      kind: 'update', title: uiText('update.available', offer.version),
      message: uiText('update.description', offer.source === 'gitee' ? 'Gitee' : 'GitHub'),
      buttons: [
        { id: 'later', label: uiText('update.later') },
        { id: 'install', label: uiText('update.install'), primary: true },
      ],
      cancel: 'later',
    });
    if (result.id !== 'install') return;
    toast(uiText('update.downloading'), { ms: 8000 });
    await invoke('install_update', { version: offer.version });
  } catch (e) {
    toast(uiText(updateErrors[e] || 'update.install-failed'), { error: true, ms: 7000 });
  } finally {
    offering = false;
  }
}

export async function showCrashReport() {
  try {
    const report = await invoke('crash_report');
    if (!report) {
      toast(uiText('update.crash-empty'));
      return;
    }
    const choice = await ask({
      kind: 'crash-report', title: uiText('update.crash-report'), wide: true,
      message: uiText('update.crash-description'),
      body: el('pre', '', { text: report }),
      buttons: [
        { id: 'close', label: uiText('ai_cli.close') },
        { id: 'copy', label: uiText('update.crash-copy-issue'), primary: true },
      ],
      cancel: 'close',
    });
    if (choice.id === 'copy') {
      await writeClip(report);
      await invoke('open_external', { url: 'https://github.com/3388590759-cloud/postil/issues/new' });
    }
  } catch {
    toast(uiText('update.crash-action-failed'), { error: true });
  }
}
