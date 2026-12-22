import { FRONTEND_STRATEGY_TYPE } from '../util/frontendUsers';
import Log from '../util/Log';
import fs, { readFileSync } from 'fs';
import path from 'path';
import { load, dump } from 'js-yaml';
import AppConfig, { StrategyInstanceConfig } from './AppConfig';
import { normalizePercentFields, formatPercentFields } from './percentConfig';
import { validateConfigFile, coerceMaxInvestment } from './configValidation';
import { expandStrategyInstances } from '../util/strategyInstances';

class ConfigService {
  private configPath = process.env.CONFIG_PATH || './config.yml';
  public config: AppConfig;
  private static instance: ConfigService;
  private listeners: Array<() => void> = [];
  private reloadTimer: NodeJS.Timeout | null = null;

  private constructor() {
    this.loadConfig();
    this.watchConfig();
  }

  static getInstance() {
    if (ConfigService.instance == null) {
      ConfigService.instance = new ConfigService();
    }
    return ConfigService.instance;
  }

  // Percent fields are written with a '%' suffix (e.g. 40 -> "40%") so the
  // unit is visible in config.yml. loadConfig() accepts both forms.
  // A copy of this.config as last loaded (normalised). writeConfig diffs the in-memory config against it to find what a caller changed.
  private loadedSnapshot: AppConfig | null = null;

  // Strategies mutate their block of the in-memory config and write the WHOLE object back. If config.yml was edited meanwhile and the
  // watcher had not reloaded yet, that write put the old values back over the operator's edit (2026-11-02: maxInvestment 300000 set at
  // 12:34 was 100000 again at 12:40:00, when BulkPcrAutoStart wrote the file). So when the object being written IS the in-memory config,
  // only the keys that differ from the snapshot taken at load are applied onto a fresh read of the file; everything else in the file,
  // including an edit this process has not loaded yet, stays as it is.
  private mergeIntoFile(config: AppConfig): AppConfig {
    if (config !== this.config || !this.loadedSnapshot) return config;
    let fresh: any;
    try {
      fresh = load(readFileSync(this.configPath, 'utf8'));
    } catch {
      return config;
    }
    if (!fresh || typeof fresh !== 'object') return config;
    const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);
    const applyDelta = (cur: any, snap: any, target: any) => {
      for (const k of Object.keys(cur || {})) if (!same(cur[k], snap?.[k])) target[k] = cur[k];
      for (const k of Object.keys(snap || {})) if (!(cur && k in cur)) delete target[k];
    };
    fresh.settings = fresh.settings || {};
    applyDelta(config.settings, this.loadedSnapshot.settings, fresh.settings);
    fresh.strategies = Array.isArray(fresh.strategies) ? fresh.strategies : [];
    // Several blocks can share one instanceKey (the same type with no userId, e.g. two SimpleContinuousStrategy blocks with different brokers).
    // Pair them by their position among the blocks of that key (n-th in memory <-> n-th in the snapshot <-> n-th in the file). Keying a Map or a
    // find() by instanceKey alone paired EVERY block with the first file block and the LAST snapshot block, so a change to one block
    // (enabled: false) was judged "unchanged" against another block's snapshot and was dropped (2026-12-15 combinedMaxProfit lock).
    const nth = (list: any[], key: string, n: number) => list.filter((s: any) => s && this.instanceKey(s) === key)[n];
    const seen = new Map<string, number>();
    for (const cur of config.strategies || []) {
      const key = this.instanceKey(cur);
      const n = seen.get(key) || 0;
      seen.set(key, n + 1);
      const block = nth(fresh.strategies, key, n);
      const snap = nth(this.loadedSnapshot.strategies || [], key, n);
      if (!block) { if (!snap) fresh.strategies.push(cur); continue; } // a block the operator removed meanwhile is not resurrected
      applyDelta(cur, snap, block);
    }
    return fresh as AppConfig;
  }

  public writeConfig(configIn: AppConfig, opts?: { preserveTopLevelKeys?: boolean }) {
    const config = this.mergeIntoFile(configIn);
    const shaped: AppConfig = {
      ...config,
      settings: formatPercentFields(config.settings as any),
      strategies: (config.strategies || []).map(s => formatPercentFields(s)),
    } as AppConfig;
    // Opt-in (POST /config only): that caller built the config from settings + strategies only (flatToConfig) and must not delete the
    // other top-level blocks of the file (`forecast:` and any future one), so keep every top-level key the file has and the new object
    // lacks. Every other caller writes the full in-memory config and keeps the plain behaviour.
    if (opts?.preserveTopLevelKeys) try {
      const onDisk: any = load(readFileSync(this.configPath, 'utf8'));
      if (onDisk && typeof onDisk === 'object') for (const k of Object.keys(onDisk)) if (!(k in shaped)) (shaped as any)[k] = onDisk[k];
    } catch { /* unreadable file: write what we have */ }
    // Atomic: write a temp file in the same directory, fsync, then rename over the target. A watcher/reader (or a crash,
    // ENOSPC) can therefore never see an empty or half-written config.yml. Synchronous end to end, so two POST /config
    // handlers in this process cannot interleave their writes either.
    const tmp = `${this.configPath}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, dump(shaped, { noRefs: true }), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, this.configPath);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
      throw e;
    }
    // Memory follows the file at once, so the next write diffs against what was just written (the watcher's reload comes later).
    if (configIn === this.config) {
      try { this.loadConfig(); } catch (e) { Log.log(`[ConfigService] reload after write failed (the watcher retries): ${(e as Error).message}`); }
    }
  }

  public getConfig(): AppConfig {
    return this.config;
  }

  public configToFlat(): Record<string, any> {
    const flat: Record<string, any> = { settings: this.config.settings };
    for (const strategy of this.config.strategies || []) {
      const { type, ...rest } = strategy;
      const base = type.charAt(0).toLowerCase() + type.slice(1);
      // The first instance of a type keeps the plain key (what the admin UI already uses); further instances of the
      // same type (told apart by userId) get `<key>:<userId>` so none is collapsed onto another.
      let key = base;
      if (key in flat) {
        key = `${base}:${(rest as any).userId ?? ''}`;
        for (let i = 2; key in flat; i++) key = `${base}:${(rest as any).userId ?? ''}#${i}`;
      }
      flat[key] = { type, ...rest };
    }
    return flat;
  }

  public flatToConfig(flat: Record<string, any>): AppConfig {
    const { settings, ...rest } = flat;
    const strategies = Object.values(rest).filter((v): v is StrategyInstanceConfig => !!v && typeof v.type === 'string');
    return { settings, strategies } as AppConfig;
  }

  // Identity of a strategy instance for save-time comparisons: type + userId (userId defaults to the type, as
  // Strategies.initialize does).
  public instanceKey(s: { type: string; userId?: string }): string {
    return `${s.type}|${s.userId || s.type}`;
  }

  // The config block of ONE instance (type + userId, userId defaulting to the type), or undefined when config.yml has none.
  // getStrategyConfig(type) below returns only the FIRST block of a type, which is wrong for a type configured several times.
  public findInstanceConfig(type: string, userId: string): StrategyInstanceConfig | undefined {
    return (this.config.strategies || []).find(s => s.type === type && (s.userId || s.type) === userId);
  }

  // Same, with a disabled stub for a missing block: what every strategy's cfg() used to spell out for itself.
  public getInstanceConfig(type: string, userId: string): StrategyInstanceConfig {
    return this.findInstanceConfig(type, userId) ?? { type, enabled: false };
  }

  // The runnable instances (RuleBased rules and per-broker children expanded, see util/strategyInstances.ts), for lookups by the
  // instance userId; findInstanceConfig/getStrategyConfig below address the raw config.yml blocks.
  public getInstances(): StrategyInstanceConfig[] {
    return expandStrategyInstances(this.config.strategies || []);
  }

  public getStrategyConfig(type: string): StrategyInstanceConfig {
    const strategies = this.config.strategies || [];
    return strategies.find(s => s.type === type) || { type, enabled: false };
  }

  // One warning per distinct problem per process, not one per reload.
  private warnedKeys = new Set<string>();
  private warnOnce(msg: string) {
    if (this.warnedKeys.has(msg)) return;
    this.warnedKeys.add(msg);
    Log.log(`[ConfigService] WARNING: ${msg}`);
  }
  private warnConfigKeys(parsed: any) {
    for (const s of parsed.strategies || []) {
      const id = `${s?.type}${s?.userId ? ':' + s.userId : ''}`;
      if (s && s.broker !== undefined) this.warnOnce(`${id}: config key broker is REMOVED, use brokers: [...] - it is ignored (the strategy trades on ${Array.isArray(s.brokers) && s.brokers.length ? s.brokers.join(', ') : 'kite'})`);
    }
  }

  private loadConfig() {
    // Any failure to read or validate the file is handled the same way: a
    // file that is not valid is never traded on. At startup this fails closed
    // (throws); on a live reload the previous config stays in effect and the
    // error is logged - a half-written or mid-edit file must not crash a
    // running trading process.
    let parsed: any;
    let errors: string[];
    try {
      parsed = load(readFileSync(this.configPath, 'utf8'));
      errors = validateConfigFile(parsed);
    } catch (e) {
      errors = [`config file does not parse: ${(e as Error).message}`];
    }
    if (errors.length > 0) {
      const msg = `config file rejected: ${errors.join('; ')}`;
      if (!this.config) throw new Error(msg);
      Log.log(`[ConfigService] ${msg} - keeping previous config`);
      return;
    }
    this.warnConfigKeys(parsed);
    // Percent fields may be written as "2" or "2%"; normalise to numbers so
    // every consumer does arithmetic on a number.
    // maxInvestment may be quoted in YAML ("100000"): coerced to a number.
    const normalizeBlock = (o: any) => {
      if (!o) return o;
      return normalizePercentFields(o.maxInvestment !== undefined ? { ...o, maxInvestment: coerceMaxInvestment(o.maxInvestment) } : o);
    };
    parsed.settings = normalizeBlock(parsed.settings);
    if (Array.isArray(parsed.strategies)) {
      parsed.strategies = parsed.strategies.map((s: any) => normalizeBlock(s));
    }
    this.config = parsed as AppConfig;
    this.loadedSnapshot = JSON.parse(JSON.stringify(this.config));
    Log.log(`Config Updated: ${(this.config.strategies || []).length} strategies (${(this.config.strategies || []).map((s: any) => `${s.type}${s.userId ? ':' + s.userId : ''}${s.enabled || s.type === FRONTEND_STRATEGY_TYPE ? '' : '(off)'}`).join(', ')})`);
    for (const cb of this.listeners) {
      try { cb(); } catch (e) { Log.log(`[ConfigService] onChange listener failed: ${(e as Error).message}`); }
    }
  }

  // Runs after every successful (re)load, so config-derived state held outside
  // this class (strategy enabled flags, the order process's user-settings
  // cache) follows config.yml edits without a manual sync. Not called for a
  // rejected file. Listeners must not call reloadNow() (would recurse).
  public onChange(cb: () => void): void {
    this.listeners.push(cb);
  }

  // Forces an immediate re-read for callers that must act on a write they just
  // made, without waiting for the watcher's debounce.
  public reloadNow(): void {
    this.loadConfig();
  }

  // Watches the parent directory (inotify, event-driven) filtered on the file
  // name, not the file itself: editors, `sed -i` and `git checkout` save by
  // replacing the inode, which silently kills a watch on the file path after
  // the first change. Events are debounced since one save fires several.
  private watchConfig() {
    const dir = path.dirname(this.configPath);
    const base = path.basename(this.configPath);
    const arm = () => {
      try {
        // persistent: false - the watcher alone never keeps a process alive (every real process has its sockets / servers): a standalone test or
        // script that imports the config ends when its work is done instead of hanging on this handle (2026-12-22: tests run directly never exited).
        const w = fs.watch(dir, { persistent: false }, (_evt, name) => {
          if (name && name !== base) return;
          if (this.reloadTimer) clearTimeout(this.reloadTimer);
          this.reloadTimer = setTimeout(() => {
            this.reloadTimer = null;
            Log.log('Config file changed. Reloading...');
            this.loadConfig();
          }, 200);
        });
        w.on('error', (e) => {
          Log.log(`[ConfigService] config watcher error: ${e.message} - re-arming`);
          w.close();
          setTimeout(arm, 1000).unref();
        });
      } catch (e) {
        Log.log(`[ConfigService] could not watch ${dir}: ${(e as Error).message} - retrying`);
        setTimeout(arm, 5000).unref();
      }
    };
    arm();
  }

}

export default ConfigService.getInstance()
