import Log from '../util/Log';
import { Strategy } from './strategy';
import SentimentStrategy from './SentimentStrategy';
import GapStrategy from './GapStrategy';
import RuleBasedStrategy from './RuleBasedStrategy';
import GoodMorningStrategy from './GoodMorningStrategy';
import SupportResistanceStrategy from './SupportResistanceStrategy';
import TargetReachStrategy from './TargetReachStrategy';
import ContinuousStrategy from './ContinuousStrategy';
import SimpleContinuousStrategy from './SimpleContinuousStrategy';
import SteppedSimpleContinuousStrategy from './SteppedSimpleContinuousStrategy';
import SizedByNeedSimpleContinuousStrategy from './SizedByNeedSimpleContinuousStrategy';
import DoubledOnceSimpleContinuousStrategy from './DoubledOnceSimpleContinuousStrategy';
import CombinedProfitSimpleContinuousStrategy from './CombinedProfitSimpleContinuousStrategy';
import DoubledAlwaysSimpleContinuousStrategy from './DoubledAlwaysSimpleContinuousStrategy';
import AddOnStopSimpleContinuousStrategy from './AddOnStopSimpleContinuousStrategy';
import AveragingStrategy from './AveragingStrategy';
import ScaledHedgedStrategy from './ScaledHedgedStrategy';
import BulkPcrStrategy from './BulkPcrStrategy';
import BulkPcrAutoStartStrategy from './BulkPcrAutoStartStrategy';
import TopStockOptionsOpeningGapStrategy from './TopStockOptionsOpeningGapStrategy';
import ResultsGapStrategy from './ResultsGapStrategy';
import HourlyStrategy from './HourlyStrategy';
import ButterflyStrategy from './ButterflyStrategy';
import RecommendationStrategy from './RecommendationStrategy';
import NiftyChangeStrategy from './NiftyChangeStrategy';
import MomentumAtFixedTimeStrategy from './MomentumAtFixedTimeStrategy';
import OptimizedTradeStrategy from './OptimizedTradeStrategy';
import NextWeekStrategy from './NextWeekStrategy';
import GammaBurstStrategy from './GammaBurstStrategy';
import BreakoutStrategy from './BreakoutStrategy';
import EmaCrossoverStrategy from './EmaCrossoverStrategy';
import ExpiryStrategy from './ExpiryStrategy';
import ExpiryRocStrategy from './ExpiryRocStrategy';
import HighLowStrategy from './HighLowStrategy';
import WeeklyStraddleStrategy from './WeeklyStraddleStrategy';
import MartingaleStrategy from './MartingaleStrategy';
import RangeBreakoutStrategy from './RangeBreakoutStrategy';
import AverageSkewStrategy from './AverageSkewStrategy';
import FrontendStrategy from './FrontendStrategy';
import WeeklyMomentumStrategy from './WeeklyMomentumStrategy';
import { StrategyInstanceConfig } from '../prism/AppConfig';
import { expandRuleBasedConfig, expandStrategyInstances } from '../util/strategyInstances';

const STRATEGY_REGISTRY = new Map<string, new (userId?: string) => Strategy>();
STRATEGY_REGISTRY.set('SentimentStrategy', SentimentStrategy);
STRATEGY_REGISTRY.set('GapStrategy', GapStrategy);
STRATEGY_REGISTRY.set('RuleBasedStrategy', RuleBasedStrategy);
STRATEGY_REGISTRY.set('GoodMorningStrategy', GoodMorningStrategy);
STRATEGY_REGISTRY.set('SupportResistanceStrategy', SupportResistanceStrategy);
STRATEGY_REGISTRY.set('TargetReachStrategy', TargetReachStrategy);
STRATEGY_REGISTRY.set('ContinuousStrategy', ContinuousStrategy);
STRATEGY_REGISTRY.set('BulkPcrStrategy', BulkPcrStrategy);
STRATEGY_REGISTRY.set('BulkPcrAutoStartStrategy', BulkPcrAutoStartStrategy);
STRATEGY_REGISTRY.set('TopStockOptionsOpeningGapStrategy', TopStockOptionsOpeningGapStrategy);
STRATEGY_REGISTRY.set('ResultsGapStrategy', ResultsGapStrategy);
STRATEGY_REGISTRY.set('HourlyStrategy', HourlyStrategy);
STRATEGY_REGISTRY.set('ButterflyStrategy', ButterflyStrategy);
STRATEGY_REGISTRY.set('RecommendationStrategy', RecommendationStrategy);
STRATEGY_REGISTRY.set('NiftyChangeStrategy', NiftyChangeStrategy);
STRATEGY_REGISTRY.set('MomentumAtFixedTimeStrategy', MomentumAtFixedTimeStrategy);
STRATEGY_REGISTRY.set('OptimizedTradeStrategy', OptimizedTradeStrategy);
STRATEGY_REGISTRY.set('NextWeekStrategy', NextWeekStrategy);
STRATEGY_REGISTRY.set('GammaBurstStrategy', GammaBurstStrategy);
STRATEGY_REGISTRY.set('BreakoutStrategy', BreakoutStrategy);
STRATEGY_REGISTRY.set('EmaCrossoverStrategy', EmaCrossoverStrategy);
STRATEGY_REGISTRY.set('ExpiryStrategy', ExpiryStrategy);
STRATEGY_REGISTRY.set('ExpiryRocStrategy', ExpiryRocStrategy);
STRATEGY_REGISTRY.set('HighLowStrategy', HighLowStrategy);
STRATEGY_REGISTRY.set('WeeklyStraddleStrategy', WeeklyStraddleStrategy);
STRATEGY_REGISTRY.set('MartingaleStrategy', MartingaleStrategy);
STRATEGY_REGISTRY.set('RangeBreakoutStrategy', RangeBreakoutStrategy);
STRATEGY_REGISTRY.set('AverageSkewStrategy', AverageSkewStrategy);
STRATEGY_REGISTRY.set('SimpleContinuousStrategy', SimpleContinuousStrategy);
STRATEGY_REGISTRY.set('SteppedSimpleContinuousStrategy', SteppedSimpleContinuousStrategy);
STRATEGY_REGISTRY.set('SizedByNeedSimpleContinuousStrategy', SizedByNeedSimpleContinuousStrategy);
STRATEGY_REGISTRY.set('DoubledOnceSimpleContinuousStrategy', DoubledOnceSimpleContinuousStrategy);
STRATEGY_REGISTRY.set('DoubledAlwaysSimpleContinuousStrategy', DoubledAlwaysSimpleContinuousStrategy);
STRATEGY_REGISTRY.set('AddOnStopSimpleContinuousStrategy', AddOnStopSimpleContinuousStrategy);
STRATEGY_REGISTRY.set('CombinedProfitSimpleContinuousStrategy', CombinedProfitSimpleContinuousStrategy);
STRATEGY_REGISTRY.set('AveragingStrategy', AveragingStrategy);
STRATEGY_REGISTRY.set('ScaledHedgedStrategy', ScaledHedgedStrategy);
STRATEGY_REGISTRY.set('FrontendStrategy', FrontendStrategy);
STRATEGY_REGISTRY.set('WeeklyMomentumStrategy', WeeklyMomentumStrategy);

// Backtest only: swaps the class of a strategy type (src/tools/backtest/run.ts).
export function registerStrategy(type: string, cls: new (userId?: string) => Strategy): void {
    STRATEGY_REGISTRY.set(type, cls);
}

export function createStrategy(config: StrategyInstanceConfig): Strategy | null {
    const StrategyClass = STRATEGY_REGISTRY.get(config.type);
    if (!StrategyClass) {
        Log.log(`[StrategyFactory] Unknown strategy type: ${config.type}`);
        return null;
    }
    const userId = config.userId || config.type;
    const strategy = new StrategyClass(userId);
    strategy.enabled = config.enabled;
    return strategy;
}

export { expandRuleBasedConfig };

export function createStrategiesFromConfig(configs: StrategyInstanceConfig[]): Strategy[] {
    return expandStrategyInstances(configs)   // RuleBasedStrategy → one config per rule, single-broker types → one per broker
        .map((config) => {                  // Instantiate each config → Strategy
            // One bad constructor must not abort the whole map: strategiesProcess would start with zero strategies, and every
            // other (live-position-managing) strategy would be gone with it.
            try {
                return createStrategy(config);
            } catch (e) {
                Log.log(`[StrategyFactory] ALERT: failed to create ${config.type}${config.userId ? ':' + config.userId : ''} - skipping it, the others are unaffected:`, e);
                return null;
            }
        })
        .filter((s): s is Strategy => s !== null);
}
