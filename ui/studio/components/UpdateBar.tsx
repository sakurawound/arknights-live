import type { UpdateState } from '../../../src/main/updater';
import { getUpdateDismissKey, isUpdateBarVisible } from '@shared/updater-ui';
import { resolveUpdateNotesMarkdown } from './UpdateNotesModal';

export interface UpdateBarProps {
  state: UpdateState | null;
  dismissedKey: string;
  showError: boolean;
  openError: string;
  onRetry: () => void;
  onOpenUrl: (url: string) => void;
  onOpenNotes?: () => void;
  onDismiss: (key: string) => void;
  onDismissError: () => void;
}

/** 顶栏下方只读版本提醒条；仅在检测到 GitHub 新版本或用户手动检查失败时显示，引导手动前往 GitHub 更新。 */
export function UpdateBar({
  state,
  dismissedKey,
  showError,
  openError,
  onRetry,
  onOpenUrl,
  onOpenNotes,
  onDismiss,
  onDismissError,
}: UpdateBarProps) {
  if (
    !state ||
    !isUpdateBarVisible({
      updateState: state,
      dismissedKey,
      showErrorBar: showError,
      openError,
    })
  ) {
    return null;
  }
  const { status, latestVersion } = state;
  const isErrorVisible = status === 'error' && showError;
  const currentDismissKey = getUpdateDismissKey(state);
  const verText = latestVersion ? `v${latestVersion}` : '新版本';
  const hasNotes = Boolean(onOpenNotes && resolveUpdateNotesMarkdown(state));
  const notesTitle = state.releaseNotes.length ? state.releaseNotes.join('\n') : undefined;
  const firstNote = state.releaseNotes[0] || '';
  const mainTitle = status === 'error' ? state.error || '检查更新失败，请重试' : openError || notesTitle;

  return (
    <div class={`st-update-bar is-${status}`} role="status">
      <div class="st-update-bar-main" title={mainTitle}>
        <span class="st-update-dot" />
        {status === 'available' && (
          <>
            <strong>发现新版本 {verText}</strong>
            <span class={`st-update-note ${openError ? 'is-warn' : ''}`}>
              {openError || firstNote || '请前往 GitHub Releases 手动下载更新'}
            </span>
          </>
        )}
        {isErrorVisible && (
          <>
            <strong>检查更新失败</strong>
            <span class="st-update-note is-warn">{state.error || '请检查网络连接或稍后重试'}</span>
          </>
        )}
      </div>

      <div class="st-update-bar-actions">
        {hasNotes && status === 'available' && (
          <button type="button" class="st-update-btn" onClick={onOpenNotes}>
            更新详情
          </button>
        )}
        {status === 'available' && (
          <>
            <button type="button" class="st-update-btn primary" onClick={() => onOpenUrl(state.releaseUrl)}>
              前往 GitHub 更新 ↗
            </button>
            {currentDismissKey && (
              <button type="button" class="st-update-btn" onClick={() => onDismiss(currentDismissKey)}>
                稍后
              </button>
            )}
          </>
        )}
        {isErrorVisible && (
          <>
            <button type="button" class="st-update-btn primary" onClick={onRetry}>
              重试
            </button>
            <button type="button" class="st-update-btn" onClick={() => onOpenUrl(state.releaseUrl)}>
              GitHub ↗
            </button>
            <button type="button" class="st-update-btn" onClick={onDismissError}>
              关闭
            </button>
          </>
        )}
      </div>
    </div>
  );
}
