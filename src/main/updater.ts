/**
 * 主进程只读版本检查服务（仅查询 GitHub 官方 Releases API，不包含任何自动下载、联网修复或原地替换逻辑）。
 *
 * 职责边界：
 *   - 零外部 npm 依赖，零文件系统写入，零子进程调用，仅使用 Node 内置只读 fetch；
 *   - 查询 GitHub 官方公开接口 `https://api.github.com/repos/c-x-b/arknights-live/releases/latest`；
 *   - 比较 SemVer 版本号，检测到新版本后推送状态、提供完整更新公告 Markdown，并引导前往 GitHub 手动下载更新；
 *   - 保留纯内存本地工具函数 `isSafeRelPath` / `sha256Buffer` / `extractZipEntries` 供插件本地安全校验复用。
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';

export const GITHUB_REPO_OWNER = 'c-x-b';
export const GITHUB_REPO_NAME = 'arknights-live';
export const DEFAULT_GITHUB_RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases/latest`;
export const DEFAULT_GITHUB_RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases`;

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 8192;
const WIN32_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const ALLOWED_RELEASE_PATH_PREFIX = `/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases`;

export type UpdateStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'error';

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  latestVersion?: string;
  publishedAt?: string;
  releaseNotes: string[];
  releaseNotesMarkdown?: string;
  releaseUrl: string;
  error?: string;
  checkedAt?: string;
}

export interface UpdaterServiceOptions {
  currentVersion: string;
  apiUrl?: string;
  releasesPageUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  log?: (level: 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>) => void;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
}

interface GitHubLatestReleasePayload {
  tag_name?: unknown;
  name?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  body?: unknown;
  draft?: unknown;
  prerelease?: unknown;
}

export function parseSemver(raw: string): ParsedSemver | null {
  const s = String(raw || '').trim().replace(/^v/i, '');
  const m = s.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  );
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return String(x).localeCompare(String(y));
  }
  return 0;
}

export function isSafeRelPath(rel: string): boolean {
  if (typeof rel !== 'string' || !rel || rel.length > 512) return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || /[<>:"|?*\x00-\x1f]/.test(rel)) {
    return false;
  }
  const parts = rel.split(/[\\/]/);
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (seg.endsWith('.') || seg.endsWith(' ')) return false;
    if (WIN32_RESERVED_NAME_RE.test(seg)) return false;
  }
  return true;
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32Buffer(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 纯内存 ZIP 解包器（供本地插件导入与安全校验复用：附带 EOCD 边界、ZIP64/加密/重名拒绝、防炸弹与路径穿越校验）。
 */
export function extractZipEntries(
  zipBuf: Buffer,
  limits: { maxEntryBytes?: number; maxTotalBytes?: number; maxEntries?: number } = {},
): Map<string, Buffer> {
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
  const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES;

  if (zipBuf.length < 22) throw new Error('ZIP 文件损坏（长度不足）');
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new Error('ZIP 文件缺少合法中央目录结束记录（EOCD）');

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const centralOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('不支持 ZIP64 格式压缩包');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP 条目数超限 (${totalEntries} > ${maxEntries})`);
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('ZIP 中央目录越界');
  }

  const out = new Map<string, Buffer>();
  const seenLower = new Set<string>();
  let cumulativeBytes = 0;
  let cursor = centralOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > centralOffset + centralSize) throw new Error('ZIP 中央目录项截断');
    if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP 中央目录签名无效');

    const flags = zipBuf.readUInt16LE(cursor + 8);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);

    const entryEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > centralOffset + centralSize) {
      throw new Error('ZIP 中央目录文件名或扩展区越界');
    }

    const rawName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    cursor = entryEnd;

    if (rawName.endsWith('/')) continue;
    if ((flags & 0x0001) !== 0) {
      throw new Error(`不支持加密 ZIP 条目: ${rawName}`);
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error(`不支持 ZIP64 条目: ${rawName}`);
    }
    if (!isSafeRelPath(rawName)) {
      throw new Error(`ZIP 包含非法路径条目: ${rawName}`);
    }
    const lowerName = rawName.toLowerCase();
    if (seenLower.has(lowerName)) {
      throw new Error(`ZIP 包含重复或大小写冲突条目: ${rawName}`);
    }
    seenLower.add(lowerName);

    if (uncompSize > maxEntryBytes) {
      throw new Error(`ZIP 单文件解压体积超限 (${rawName}: ${uncompSize} > ${maxEntryBytes})`);
    }
    if (cumulativeBytes + uncompSize > maxTotalBytes) {
      throw new Error(`ZIP 累计解压体积超限 (> ${maxTotalBytes})`);
    }

    if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏: ${rawName}`);
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) throw new Error(`ZIP 文件数据越界: ${rawName}`);

    const compSlice = zipBuf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      if (compSize !== uncompSize) throw new Error(`ZIP STORE 条目长度不一致: ${rawName}`);
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compSlice, { maxOutputLength: Math.max(1, Math.min(uncompSize, maxEntryBytes)) });
    } else {
      throw new Error(`ZIP 不支持的压缩方式 (${method}): ${rawName}`);
    }
    if (data.length !== uncompSize) {
      throw new Error(`ZIP 解压长度不匹配: ${rawName}`);
    }
    if (crc32Buffer(data) !== expectedCrc) {
      throw new Error(`ZIP CRC32 校验失败: ${rawName}`);
    }
    cumulativeBytes += data.length;
    out.set(rawName, data);
  }
  return out;
}

/** 严格白名单：仅允许打开本仓库官方 GitHub Releases 页面或其子路径（如 /releases/tag/vX.Y.Z）。 */
export function isAllowedGitHubReleaseUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.hostname.toLowerCase() !== 'github.com') return false;
    const lowerPath = decodeURIComponent(u.pathname).toLowerCase();
    if (lowerPath.includes('..') || lowerPath.includes('\\') || /[\x00-\x1f]/.test(lowerPath)) {
      return false;
    }
    return lowerPath === ALLOWED_RELEASE_PATH_PREFIX || lowerPath.startsWith(`${ALLOWED_RELEASE_PATH_PREFIX}/`);
  } catch {
    return false;
  }
}

export const isAllowedUpdateUrl = isAllowedGitHubReleaseUrl;

function isAllowedApiUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.username || u.password) return false;
    if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'api.github.com') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** 从 GitHub Release Markdown 正文中提取前几条可读更新要点摘要。 */
export function extractReleaseNotes(body: unknown, maxItems = 6): string[] {
  if (typeof body !== 'string' || !body.trim()) return [];
  const out: string[] = [];
  let inFence = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    if (/^#{1,6}\s/.test(trimmed)) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (trimmed.startsWith('|')) continue;
    if (trimmed.startsWith('![')) continue;

    const cleaned = trimmed
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (cleaned.length < 4) continue;
    const clipped = cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
    if (!out.includes(clipped)) out.push(clipped);
    if (out.length >= maxItems) break;
  }
  return out;
}

export class UpdaterService extends EventEmitter {
  private readonly opts: UpdaterServiceOptions;
  private readonly fetchFn: typeof fetch;
  private readonly apiUrl: string;
  private readonly releasesPageUrl: string;
  private readonly timeoutMs: number;

  private state: UpdateState;
  private inFlightCheck: Promise<UpdateState> | null = null;

  constructor(options: UpdaterServiceOptions) {
    super();
    this.opts = { ...options };
    this.fetchFn = options.fetchFn || fetch;
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.apiUrl = options.apiUrl && isAllowedApiUrl(options.apiUrl)
      ? options.apiUrl.trim()
      : DEFAULT_GITHUB_RELEASES_API_URL;
    this.releasesPageUrl = options.releasesPageUrl && isAllowedGitHubReleaseUrl(options.releasesPageUrl)
      ? options.releasesPageUrl.trim()
      : DEFAULT_GITHUB_RELEASES_PAGE_URL;
    this.state = {
      status: 'idle',
      currentVersion: options.currentVersion,
      releaseNotes: [],
      releaseUrl: this.releasesPageUrl,
    };
  }

  private log(level: 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>): void {
    this.opts.log?.(level, msg, meta);
  }

  getState(): UpdateState {
    return {
      ...this.state,
      releaseNotes: [...this.state.releaseNotes],
    };
  }

  private setState(patch: Partial<UpdateState>): UpdateState {
    this.state = { ...this.state, ...patch };
    const snap = this.getState();
    this.emit('state', snap);
    return snap;
  }

  private async fetchJson(url: string): Promise<GitHubLatestReleasePayload> {
    if (!isAllowedApiUrl(url)) {
      throw new Error('非法的版本检查接口地址');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`请求超时 (${this.timeoutMs}ms)`)), this.timeoutMs);
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const res = await this.fetchFn(url, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `arknights-live/${this.opts.currentVersion}`,
        },
        signal: controller.signal,
      });
      if (res.status === 403 || res.status === 429) {
        throw new Error('GitHub API 请求受限，请稍后重试或直接前往 GitHub Releases 查看');
      }
      if (res.status === 404) {
        throw new Error('GitHub 仓库暂无已发布的 Release');
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
      }
      const contentLen = Number(res.headers.get('content-length') || 0);
      if (Number.isFinite(contentLen) && contentLen > MAX_HTTP_RESPONSE_BYTES) {
        throw new Error(`响应体积超限 (${contentLen} bytes)`);
      }
      if (!res.body) {
        const text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_HTTP_RESPONSE_BYTES) {
          throw new Error('响应体积超限');
        }
        return JSON.parse(text) as GitHubLatestReleasePayload;
      }
      activeReader = res.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await activeReader.read();
        if (done) break;
        const piece = Buffer.from(value);
        total += piece.length;
        if (total > MAX_HTTP_RESPONSE_BYTES) {
          throw new Error(`响应体积超限 (> ${MAX_HTTP_RESPONSE_BYTES} bytes)`);
        }
        chunks.push(piece);
      }
      activeReader = null;
      return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as GitHubLatestReleasePayload;
    } catch (err) {
      if (activeReader) {
        await activeReader.cancel().catch(() => {});
        activeReader = null;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 只读查询 GitHub 最新正式 Release；仅提醒并给出 GitHub 页面链接，不执行任何下载或覆盖。 */
  async checkForUpdates(): Promise<UpdateState> {
    if (this.inFlightCheck) return this.inFlightCheck;
    const task = this.doCheckForUpdates();
    this.inFlightCheck = task;
    try {
      return await task;
    } finally {
      if (this.inFlightCheck === task) this.inFlightCheck = null;
    }
  }

  private async doCheckForUpdates(): Promise<UpdateState> {
    this.setState({
      status: 'checking',
      error: undefined,
    });

    try {
      const data = await this.fetchJson(this.apiUrl);
      if (!data || typeof data !== 'object') {
        throw new Error('GitHub Releases 返回数据格式异常');
      }
      if (data.draft === true || data.prerelease === true) {
        throw new Error('未找到正式发布的 Release 版本');
      }
      const rawTag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
      const latestVersion = rawTag.replace(/^v/i, '');
      if (!latestVersion || !parseSemver(latestVersion)) {
        throw new Error(`GitHub Release 版本号不合法: ${rawTag || '(空)'}`);
      }

      const rawHtmlUrl = typeof data.html_url === 'string' ? data.html_url.trim() : '';
      const fallbackTagUrl = `${this.releasesPageUrl}/tag/${encodeURIComponent(rawTag || `v${latestVersion}`)}`;
      const releaseUrl = isAllowedGitHubReleaseUrl(rawHtmlUrl)
        ? rawHtmlUrl
        : isAllowedGitHubReleaseUrl(fallbackTagUrl)
          ? fallbackTagUrl
          : this.releasesPageUrl;

      const publishedAt = typeof data.published_at === 'string' ? data.published_at : undefined;
      const rawBody = typeof data.body === 'string' ? data.body.trim() : '';
      const releaseNotesMarkdown = rawBody ? rawBody.slice(0, 16_000) : undefined;
      const releaseNotes = extractReleaseNotes(rawBody);
      const checkedAt = new Date().toISOString();
      const cmp = compareSemver(latestVersion, this.opts.currentVersion);

      if (cmp <= 0) {
        this.log('info', '版本检查完成：已是最新版', { current: this.opts.currentVersion, latest: latestVersion });
        return this.setState({
          status: 'up-to-date',
          latestVersion,
          publishedAt,
          releaseNotes,
          releaseNotesMarkdown,
          releaseUrl,
          error: undefined,
          checkedAt,
        });
      }

      this.log('info', '检测到 GitHub 新版本（需手动前往更新）', {
        current: this.opts.currentVersion,
        latest: latestVersion,
        releaseUrl,
      });
      return this.setState({
        status: 'available',
        latestVersion,
        publishedAt,
        releaseNotes,
        releaseNotesMarkdown,
        releaseUrl,
        error: undefined,
        checkedAt,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log('warn', 'GitHub 版本检查失败', { error: msg });
      return this.setState({
        status: 'error',
        error: msg,
        releaseUrl: this.state.releaseUrl || this.releasesPageUrl,
        checkedAt: new Date().toISOString(),
      });
    }
  }
}
