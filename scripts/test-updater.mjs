/** 只读 GitHub 版本检查服务回归测试：SemVer、白名单 URL、更新要点/正文提取与本地 Mock API。 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  UpdaterService,
  compareSemver,
  parseSemver,
  isSafeRelPath,
  isAllowedGitHubReleaseUrl,
  extractReleaseNotes,
  DEFAULT_GITHUB_RELEASES_API_URL,
  DEFAULT_GITHUB_RELEASES_PAGE_URL,
} = require('../dist/main/updater.js');

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

await test('semver parsing and comparison', () => {
  assert.deepEqual(parseSemver('v0.4.0'), { major: 0, minor: 4, patch: 0, prerelease: [] });
  assert.equal(parseSemver('not-a-version'), null);
  assert(compareSemver('0.4.0', '0.3.2') > 0);
  assert(compareSemver('0.4.0', 'v0.4.0') === 0);
  assert(compareSemver('0.3.2', '0.4.0') < 0);
  assert(compareSemver('0.4.0', '0.4.0-rc.1') > 0);
  assert.equal(isSafeRelPath('plugin.json'), true);
  assert.equal(isSafeRelPath('../evil.js'), false);
});

await test('strict GitHub Releases URL whitelist', () => {
  assert.equal(isAllowedGitHubReleaseUrl(DEFAULT_GITHUB_RELEASES_PAGE_URL), true);
  assert.equal(isAllowedGitHubReleaseUrl('https://github.com/c-x-b/arknights-live/releases/tag/v0.4.0'), true);
  assert.equal(isAllowedGitHubReleaseUrl('https://github.com/c-x-b/arknights-live/releases/latest'), true);

  assert.equal(isAllowedGitHubReleaseUrl('http://github.com/c-x-b/arknights-live/releases'), false);
  assert.equal(isAllowedGitHubReleaseUrl('https://github.com/other/arknights-live/releases'), false);
  assert.equal(isAllowedGitHubReleaseUrl('https://github.com/c-x-b/arknights-live/releases/../blob/main/a'), false);
  assert.equal(isAllowedGitHubReleaseUrl('https://pan.quark.cn/s/abcd'), false);
  assert.equal(isAllowedGitHubReleaseUrl('https://update.954642.xyz/latest.json'), false);
  assert.equal(isAllowedGitHubReleaseUrl('file:///C:/evil.exe'), false);
  assert.equal(isAllowedGitHubReleaseUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedGitHubReleaseUrl(''), false);
});

await test('extractReleaseNotes parses markdown bullets cleanly', () => {
  const md = [
    '## v0.4.0 更新日志',
    '',
    '- 修复 **战斗推演** 特殊加成计算',
    '- 新增 [更新公告](https://github.com/c-x-b/arknights-live) 弹窗预览',
    '```js',
    'const ignored = true;',
    '```',
    '| 列1 | 列2 |',
    '![img](https://example.com/a.png)',
    '1. 优化 `ETW` 抓包提示',
  ].join('\n');
  assert.deepEqual(extractReleaseNotes(md), [
    '修复 战斗推演 特殊加成计算',
    '新增 更新公告 弹窗预览',
    '优化 ETW 抓包提示',
  ]);
});

await test('read-only contract: no auto-download, repair or apply methods', () => {
  assert.equal(DEFAULT_GITHUB_RELEASES_API_URL, 'https://api.github.com/repos/c-x-b/arknights-live/releases/latest');
  const svc = new UpdaterService({ currentVersion: '0.4.0' });
  assert.equal(typeof svc.checkForUpdates, 'function');
  assert.equal(typeof svc.getState, 'function');
  assert.equal('downloadUpdate' in svc, false);
  assert.equal('repairInstallation' in svc, false);
  assert.equal('cancelDownload' in svc, false);
  assert.equal('applyAndRestart' in svc, false);
});

await test('detects newer GitHub release, exposes markdown notes and falls back on bad html_url', async () => {
  let reqCount = 0;
  let payload = {
    tag_name: 'v0.4.1',
    html_url: 'https://evil.example/phish',
    published_at: '2026-12-28T10:00:00Z',
    body: '## 新增功能\n- 同步最新敌人数据\n- 修复 UI 细节',
    draft: false,
    prerelease: false,
  };
  let statusCode = 200;

  const srv = await startMockServer((req, res) => {
    reqCount++;
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  try {
    const svc = new UpdaterService({
      currentVersion: '0.4.0',
      apiUrl: `${srv.baseUrl}/releases/latest`,
    });

    const states = [];
    svc.on('state', (s) => states.push(s.status));

    const [r1, r2] = await Promise.all([svc.checkForUpdates(), svc.checkForUpdates()]);
    assert.equal(reqCount, 1, 'concurrent checkForUpdates must deduplicate');
    assert.equal(r1.status, 'available');
    assert.equal(r2.status, 'available');
    assert.equal(r1.latestVersion, '0.4.1');
    assert.equal(r1.releaseUrl, 'https://github.com/c-x-b/arknights-live/releases/tag/v0.4.1', 'invalid html_url must fall back to official GitHub tag URL');
    assert.deepEqual(r1.releaseNotes, ['同步最新敌人数据', '修复 UI 细节']);
    assert(r1.releaseNotesMarkdown?.includes('## 新增功能'), 'releaseNotesMarkdown must keep raw markdown');
    assert.deepEqual(states, ['checking', 'available']);

    payload = {
      tag_name: 'v0.4.0',
      html_url: 'https://github.com/c-x-b/arknights-live/releases/tag/v0.4.0',
      published_at: '2026-12-27T14:29:28Z',
      body: '## v0.4.0\n- 已发布版本',
      draft: false,
      prerelease: false,
    };
    const upToDate = await svc.checkForUpdates();
    assert.equal(upToDate.status, 'up-to-date');
    assert.equal(upToDate.releaseUrl, 'https://github.com/c-x-b/arknights-live/releases/tag/v0.4.0');

    payload = { ...payload, tag_name: 'v0.4.9', draft: true };
    const draftErr = await svc.checkForUpdates();
    assert.equal(draftErr.status, 'error');
    assert(draftErr.error?.includes('正式发布'));

    statusCode = 403;
    const rateErr = await svc.checkForUpdates();
    assert.equal(rateErr.status, 'error');
    assert(rateErr.error?.includes('受限'));
  } finally {
    await srv.close();
  }
});

console.log(`\n全部通过：${passed} / ${passed}`);
