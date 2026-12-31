import type { UpdateState } from '../../src/main/updater';

export interface UpdaterBannerUiState {
  updateState: UpdateState | null;
  dismissedKey: string;
  showErrorBar: boolean;
  openError: string;
}

export const INITIAL_UPDATER_UI_STATE: UpdaterBannerUiState = {
  updateState: null,
  dismissedKey: '',
  showErrorBar: false,
  openError: '',
};

/**
 * 收到主进程 `updater:state` 推送时收敛顶栏状态：
 * - 后台静默检查默认 `showErrorBar === false`，失败时不打扰用户；
 * - 用户手动触发「检查更新 / 重试」后，在 `checking` 过渡态保留 `showErrorBar` 意图，
 *   以便检查失败时显式展示顶栏错误提示与重试/直达 GitHub 入口。
 */
export function reduceUpdaterStatePush(prev: UpdaterBannerUiState, next: UpdateState): UpdaterBannerUiState {
  const keepOpenError = next.status === 'available';
  const keepShowError = next.status === 'error' || next.status === 'checking';
  return {
    ...prev,
    updateState: next,
    openError: keepOpenError ? prev.openError : '',
    showErrorBar: keepShowError ? prev.showErrorBar : false,
  };
}

/** 处理用户手动触发 `updater:check` 的返回结果：检查失败时在顶栏显式提示，其余状态收起错误条。 */
export function reduceUpdaterCheckResult(prev: UpdaterBannerUiState, next: UpdateState): UpdaterBannerUiState {
  return {
    ...prev,
    updateState: next,
    openError: '',
    showErrorBar: next.status === 'error',
  };
}

export function getUpdateDismissKey(state: UpdateState | null): string {
  return state?.latestVersion ? `${state.status}:${state.latestVersion}` : '';
}

export function isUpdateBarVisible(ui: UpdaterBannerUiState): boolean {
  const st = ui.updateState;
  if (!st) return false;
  const { status } = st;
  const isErrorVisible = status === 'error' && ui.showErrorBar;
  if (status !== 'available' && !isErrorVisible) return false;
  if (status === 'available') {
    const key = getUpdateDismissKey(st);
    if (key && ui.dismissedKey === key) return false;
  }
  return true;
}
