import AdblockPanel from './components/AdblockPanel.vue';
import { setPluginContext } from './api';
import { t } from './i18n';
import './styles.css';

export function activate(ctx) {
  setPluginContext(ctx);

  ctx.panels.registerGlobal({
    id: 'mir-adblock',
    // Functions (not strings) so the sidebar entry follows MIR's UI language changes.
    label: () => t('title'),
    subtitle: () => t('subtitle'),
    icon: '🛡',
    order: 52,
    component: AdblockPanel
  });

  if (ctx.commands?.register) {
    ctx.commands.register({
      id: 'mir-adblock:open',
      label: 'Adblock: 打开广告拦截面板',
      run: () => {
        ctx.panels.activateGlobal('mir-adblock');
      }
    });

    ctx.commands.register({
      id: 'mir-adblock:refresh',
      label: 'Adblock: 立即更新规则',
      run: () => {
        ctx.panels.activateGlobal('mir-adblock');
        window.dispatchEvent(new CustomEvent('mir-adblock:refresh'));
      }
    });
  }

  ctx.logger?.info?.('mir-adblock renderer plugin activated');
}

export function deactivate() {
  setPluginContext(null);
}
