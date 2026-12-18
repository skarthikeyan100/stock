import Log from '../util/Log';
import { Strategy } from "./strategy";
import configService from '../prism/ConfigService';
import { createStrategiesFromConfig, createStrategy } from './StrategyFactory';
import { expandStrategyInstances } from '../util/strategyInstances';
import { StrategyInstanceConfig } from '../prism/AppConfig';


class Strategies {
    private list : Array<Strategy> = [];
    private expandedConfigs: Map<string, StrategyInstanceConfig> = new Map();

    private reenabled?: (strategy: Strategy) => void;

    // The strategies process's hook for a strategy that must reconcile when it is enabled again (Strategy.reconcilesOnEnable).
    onReenabled(listener: (strategy: Strategy) => void) {
        this.reenabled = listener;
    }

    addToList(strategy: Strategy) {
        this.list.push(strategy);
    }

    removeFromList(userId: string) {
        this.list = this.list.filter(s => s.userId !== userId);
    }

    getList() { return this.list; }

    getByUserId(userId: string): Strategy | undefined {
        return this.list.find(s => s.userId === userId);
    }

    getExpandedConfig(userId: string): StrategyInstanceConfig | undefined {
        return this.expandedConfigs.get(userId);
    }

    // Rebuilds the broker->feed routing table (tokenRouter.ts's resolveSource reads it) from the current config, and, when asked, copies
    // each existing strategy's `enabled` from it.
    private loadExpandedConfigs(syncEnabled: boolean): number {
        const config = configService.getConfig();
        // Expand all configs (RuleBasedStrategy indicator rules, and one instance per broker for single-broker types)
        const expandedConfigArray = expandStrategyInstances(config.strategies || []);
        this.expandedConfigs.clear();
        for (const cfg of expandedConfigArray) {
            const userId = cfg.userId || cfg.type;
            this.expandedConfigs.set(userId, cfg);
            if (syncEnabled) {
                const strategy = this.list.find(s => s.userId === userId);
                if (!strategy) {
                    this.addInstanceLive(cfg, userId);
                    continue;
                }
                const turnedOn = !strategy.enabled && !!cfg.enabled;
                // Audit trail for enabled changes (what turned a strategy off or on, and when, is otherwise only visible as a config reload).
                if (!!strategy.enabled !== !!cfg.enabled) Log.log(`[Strategies] ${userId} enabled ${!!strategy.enabled} -> ${!!cfg.enabled} (config.yml reloaded)`);
                if (strategy.enabled && !cfg.enabled && strategy.reconcilesOnEnable) strategy.noteDisabled();
                strategy.enabled = cfg.enabled;
                if (turnedOn && strategy.reconcilesOnEnable && this.reenabled) {
                    strategy.stateLoaded = false; // synchronous: no tick or fill reaches it before the reconcile has run
                    this.reenabled(strategy);
                }
            }
        }
        if (syncEnabled) {
            // An instance whose block (or `brokers:` entry) was removed must stop: it keeps no config of its own, and instanceConfig() would
            // otherwise fall back to ANOTHER block of the same type.
            for (const strategy of this.list) {
                if (strategy.enabled && !this.expandedConfigs.has(strategy.userId)) {
                    strategy.enabled = false;
                    Log.log(`[Strategies] ${strategy.userId} no longer has a config block - disabled it`);
                }
            }
        }
        return this.expandedConfigs.size;
    }

    // A config reload that brings an instance the process never built (a broker added to a block's `brokers:` after startup, or a new block).
    // Before 2026-12-16 it was skipped silently, so e.g. `brokers: [kite]` -> `[kite, breeze]` at 09:35 left the -Breeze instance missing until the
    // next restart. The new instance starts unloaded (receives nothing) and reconciles with no order through the same hook as a re-enable.
    private addInstanceLive(cfg: StrategyInstanceConfig, userId: string) {
        try {
            const strategy = createStrategy(cfg);
            if (!strategy) return;
            this.list.push(strategy);
            Log.log(`[Strategies] ${userId} is new in config.yml (enabled=${!!cfg.enabled}) - created it live and reconciling (no order) before it receives ticks or fills`);
            if (this.reenabled) this.reenabled(strategy);
            else Log.log(`[Strategies] ALERT: ${userId} created live but no reconcile hook is set - it receives nothing until POST /reconcile`);
        } catch (e) {
            Log.log(`[Strategies] ALERT: ${userId} is in config.yml but could not be created - it will not trade until fixed and the process restarts:`, e);
        }
    }

    async initialize() {
        this.loadExpandedConfigs(false);
        this.list = createStrategiesFromConfig(configService.getConfig().strategies || []);
        // Per-user risk limits (loss/lot/investment) live in the order process (it's the only one that gates/executes orders) - see
        // orderProcess.ts's loadUserLimits().

        Log.log(`[Strategies] Initialized ${this.list.length} strategies:`,
            this.list.map(s => `${s.getClassName()}(${s.userId}, enabled=${s.enabled})`));
    }

    // Live config-reload for an already-running process - unlike initialize()
    // above, this must NOT touch this.list (rebuilding it would discard live
    // per-position runtime state, e.g. BulkPcrStrategy's phase/heldTsym for an
    // open position). Refreshes only config-derived state: expandedConfigs
    // and each existing strategy's enabled flag; an instance missing from the list is created (addInstanceLive).
    refreshFromConfig() {
        Log.log(`[Strategies] config reloaded: refreshed ${this.loadExpandedConfigs(true)} strategy configs`);
    }

    // For a caller that has just written config.yml and must see the effect now rather than after the watcher's debounce. The reload's
    // own onChange listener (the constructor below) does the refresh - calling refreshFromConfig() here as well ran it twice.
    syncFromConfig() {
        configService.reloadNow();
    }

    private constructor() {
        configService.onChange(() => {
            // Before initialize() there is no list to refresh yet.
            if (this.list.length > 0) this.refreshFromConfig();
        });
    }

    static instance: Strategies | null = null;

    static getInstance() {
        if (Strategies.instance == null) {
            Strategies.instance = new Strategies();
        }
        return Strategies.instance;
      }

}


export default Strategies.getInstance()
