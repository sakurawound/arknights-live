import * as fs from 'node:fs';
import * as path from 'node:path';

export function loadTerrainMap(assetsOrAppRoot: string, levelId: unknown, stage: unknown): unknown | null {
  if (typeof levelId !== 'string' || !/^act3autochess_m\d{2}$/.test(levelId)) return null;
  if (stage !== 'initial' && stage !== 'boss') return null;
  const name = `${levelId.slice('act3autochess_'.length)}-${stage}`;
  const directDir = path.join(assetsOrAppRoot, 'maps', 'tunlab', 'maps');
  const fallbackDir = path.join(assetsOrAppRoot, 'assets', 'maps', 'tunlab', 'maps');
  const directory = fs.existsSync(directDir) ? directDir : fallbackDir;
  try {
    if (!fs.existsSync(path.join(directory, `${name}.webp`))) return null;
    const bundle = JSON.parse(fs.readFileSync(path.join(directory, `${name}.json`), 'utf8'));
    return bundle.levelId === levelId && bundle.stage === stage ? bundle : null;
  } catch {
    return null;
  }
}

export interface OperatorRangeEntry {
  grid: Array<[number, number]>;
  canHitFly: boolean;
}

export type OperatorRangeMap = Record<string, OperatorRangeEntry>;

const operatorRangesCache = new Map<string, OperatorRangeMap>();

export function loadOperatorRanges(spRootOrAppRoot: string): OperatorRangeMap {
  if (!spRootOrAppRoot) return {};
  const cacheKey = path.resolve(spRootOrAppRoot);
  const hit = operatorRangesCache.get(cacheKey);
  if (hit) return hit;
  const out: OperatorRangeMap = {};
  try {
    const directVersions = path.join(cacheKey, 'data', 'versions');
    const nestedVersions = path.join(cacheKey, 'vendor', 'stronghold-sim', 'data', 'versions');
    const versionsDir = fs.existsSync(directVersions) ? directVersions : nestedVersions;
    if (!fs.existsSync(versionsDir)) {
      operatorRangesCache.set(cacheKey, out);
      return out;
    }
    const dirs = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, 'en'));
    for (const dirName of dirs) {
      const chessFile = path.join(versionsDir, dirName, 'chess.json');
      if (!fs.existsSync(chessFile)) continue;
      let raw: Record<string, any>;
      try {
        raw = JSON.parse(fs.readFileSync(chessFile, 'utf8'));
      } catch {
        continue;
      }
      if (!raw || typeof raw !== 'object') continue;
      for (const e of Object.values(raw)) {
        if (!e || typeof e !== 'object' || !Array.isArray(e.rangeGrid)) continue;
        const grid: Array<[number, number]> = [];
        for (const pt of e.rangeGrid) {
          if (Array.isArray(pt) && Number.isInteger(pt[0]) && Number.isInteger(pt[1])) {
            grid.push([pt[0], pt[1]]);
          }
        }
        if (!grid.length) continue;
        const entry: OperatorRangeEntry = { grid, canHitFly: Boolean(e.canHitFly) };
        if (typeof e.identifier === 'number' && Number.isFinite(e.identifier)) {
          out[String(e.identifier)] = entry;
        }
        if (typeof e.charId === 'string' && e.charId) {
          out[e.charId] = entry;
          // 卫戍协议里的阿米娅固定为医疗形态，互映兜底
          if (e.charId === 'char_1037_amiya3') out['char_002_amiya'] = entry;
        }
      }
    }
  } catch {
    /* 读取异常时返回已解析部分或空映射 */
  }
  operatorRangesCache.set(cacheKey, out);
  return out;
}

export function loadRouteData(root: string): unknown | null {
  try {
    const dataDir = path.join(root, 'data');
    const data = JSON.parse(fs.readFileSync(path.join(dataDir, 'routes.json'), 'utf8'));
    if (!data || typeof data !== 'object' || !data.modes || !data.levels) return null;
    const versionsDir = path.join(dataDir, 'versions');
    if (fs.existsSync(versionsDir)) {
      const versions: Record<string, unknown> = {};
      for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const verFile = path.join(versionsDir, entry.name, 'routes.json');
        if (!fs.existsSync(verFile)) continue;
        try {
          const archived = JSON.parse(fs.readFileSync(verFile, 'utf8'));
          if (archived && typeof archived === 'object' && archived.modes && archived.levels) {
            versions[entry.name] = archived;
          }
        } catch {
          /* ignore broken archived file */
        }
      }
      if (Object.keys(versions).length) {
        return { ...data, versions };
      }
    }
    return data;
  } catch {
    return null;
  }
}
