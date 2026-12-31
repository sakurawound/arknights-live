import { useEffect } from 'preact/hooks';
import type { UpdateState } from '../../../src/main/updater';
import { SimpleMarkdown } from '@shared/SimpleMarkdown';

function formatDate(raw?: string): string {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function resolveUpdateNotesMarkdown(state: UpdateState | null): string {
  if (!state) return '';
  if (state.releaseNotesMarkdown && state.releaseNotesMarkdown.trim()) {
    return state.releaseNotesMarkdown.trim();
  }
  if (state.releaseNotes?.length) {
    return state.releaseNotes.map((line) => `- ${line}`).join('\n');
  }
  return '';
}

export interface UpdateNotesModalProps {
  open: boolean;
  state: UpdateState | null;
  onClose: () => void;
  onOpenUrl: (url: string) => void;
}

/** 进阶更新公告弹窗：完整渲染 GitHub Release 更新说明，引导手动前往 GitHub 下载更新。 */
export function UpdateNotesModal({ open, state, onClose, onOpenUrl }: UpdateNotesModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || !state) return null;
  const md = resolveUpdateNotesMarkdown(state);
  if (!md) return null;

  const ver = state.latestVersion ? `v${state.latestVersion}` : `v${state.currentVersion}`;
  const dateText = formatDate(state.publishedAt);
  const statusTag = state.status === 'available' ? '有新版本' : state.status === 'up-to-date' ? '当前最新' : '';

  return (
    <div class="st-modal-mask" role="dialog" aria-modal="true" aria-label={`${ver} 更新公告`} onClick={onClose}>
      <div class="st-modal-card st-update-modal" onClick={(e) => e.stopPropagation()}>
        <div class="st-modal-head">
          <div class="st-modal-title-wrap">
            <h3>Arknights Live {ver} 更新公告</h3>
            <div class="st-modal-meta">
              {statusTag && <span class={`st-modal-badge is-${state.status}`}>{statusTag}</span>}
              {dateText && <span>发布于 {dateText}</span>}
            </div>
          </div>
          <button type="button" class="st-modal-close" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>

        <div class="st-modal-body">
          <SimpleMarkdown markdown={md} onOpenUrl={onOpenUrl} />
        </div>

        <div class="st-modal-foot">
          {state.releaseUrl && (
            <button type="button" class="st-update-btn primary" onClick={() => onOpenUrl(state.releaseUrl)}>
              前往 GitHub 手动更新 ↗
            </button>
          )}
          <button type="button" class="st-update-btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
