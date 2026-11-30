/**
 * FrontendStrategy: the block that lists the frontend users who count as a strategy (lock profits, combinedMaxProfit, status).
 * Run: npx tsc, then: node ./dist/test/frontendStrategy.test.js
 */
import assert from 'assert';
import { frontendUsers, isLockOwner } from '../util/frontendUsers';
import { validateConfigFile } from '../prism/configValidation';
import { expandStrategyInstances } from '../util/strategyInstances';
import { createStrategiesFromConfig } from '../strategy/StrategyFactory';
import FrontendStrategy from '../strategy/FrontendStrategy';

const block = (extra: any = {}) => ({ type: 'FrontendStrategy', users: ['Me@Example.com'], ...extra });
const errors = (strategies: any[]) => validateConfigFile({ settings: {}, strategies }).filter((e) => /FrontendStrategy/.test(e));

// 1. Who counts: every strategy, and the listed users whatever the letter case; no block = no user.
const users = frontendUsers([block(), { type: 'SimpleContinuousStrategy', enabled: false }] as any);
assert.deepStrictEqual([...users], ['me@example.com']);
assert.ok(isLockOwner('SimpleContinuousStrategy-ANT', users));
assert.ok(isLockOwner('me@example.com', users) && isLockOwner('ME@example.com', users));
assert.ok(!isLockOwner('other@example.com', users));
assert.strictEqual(frontendUsers([] as any).size, 0);
assert.ok(!isLockOwner('me@example.com', frontendUsers([] as any)));

// 2. Only `users` matters: other keys (enabled, maxProfit) change nothing.
assert.deepStrictEqual([...frontendUsers([block({ enabled: false, maxProfit: 1 })] as any)], ['me@example.com']);

// 3. Validation: no brokers / enabled / maxProfit needed; users must be a non-empty list of emails; one block.
assert.deepStrictEqual(errors([block()]), []);
assert.deepStrictEqual(errors([block({ enabled: true })]), []);
assert.strictEqual(errors([{ type: 'FrontendStrategy' }]).length, 1);
assert.strictEqual(errors([block({ users: [] })]).length, 1);
assert.strictEqual(errors([block({ users: 'me@example.com' })]).length, 1);
assert.strictEqual(errors([block({ users: ['not-an-email'] })]).length, 1);
assert.strictEqual(errors([block({ enabled: false, users: [] })]).length, 1);
assert.strictEqual(errors([block(), block()]).length, 1);

// 4. One instance, not split per broker, never trading: it receives no events.
assert.strictEqual(expandStrategyInstances([block()] as any).length, 1);
assert.strictEqual((expandStrategyInstances([block()] as any)[0] as any).broker, undefined);
const [instance] = createStrategiesFromConfig([block()] as any);
assert.ok(instance instanceof FrontendStrategy);
assert.strictEqual(instance.userId, 'FrontendStrategy');
instance.stateLoaded = true;
assert.strictEqual(instance.receivesEvents(), false);

console.log('ALL TESTS PASSED');
process.exit(0);
