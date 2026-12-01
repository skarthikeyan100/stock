# Third-round full review (report only)

Range: `git diff 52d6366..53e3d8e` (151 commits, includes 0637868). Started 2026-12-01.
Uncommitted work looked at: `config.yml`, `CLAUDE.md`, strategy state dotfiles (`git diff HEAD`); data masters and reports excluded.
No source, config, test or state file is changed by this review.

Status: TODO | IN-PROGRESS | DONE (date). Findings per chunk in `docs/review/CR3-<id>.md`, summary in `CR3-SUMMARY.md`. Resume: pick any non-DONE chunk.

| id | scope | files | +/- | status | findings |
|---|---|---|---|---|---|
| C1 | Order bookkeeping, owners, order keys, realized reconcile, never-short, locked sells, mirror | 8 | +944/-147 | DONE 2026-12-01 | CR3-C1.md: 1 med, 7 low (+1 moved to C3) |
| C2 | Order process core: dispatch, executor base, chunked orders, protection, exits, paper, stop sells | 13 | +798/-276 | DONE 2026-12-01 | CR3-C2.md: 1 low |
| C3 | Kite executor, client, GTT release, Kite pending tracker | 4 | +1028/-225 | DONE 2026-12-01 | CR3-C3.md: 1 low |
| C4 | ANT executor, client, contract master, ANT pending tracker | 4 | +271/-143 | DONE 2026-12-01 | CR3-C4.md: no new finding |
| C5 | Breeze executor, client, Breeze pending tracker | 3 | +283/-142 | DONE 2026-12-01 | CR3-C5.md: 1 med, 1 low |
| C6 | Prism executor, generic pending tracker, broker retry/queue/fill-wait helpers | 10 | +478/-71 | DONE 2026-12-01 | CR3-C6.md: 1 high, 1 med |
| C7 | Lock profits, locked (clicked-price) entries / square-offs / order list | 5 | +1193/-0 | DONE 2026-12-01 | CR3-C7.md: 1 low |
| C8 | Strategies-process monitors: global/combined max profit, marks, order client, latches, trip helpers | 13 | +610/-84 | DONE 2026-12-01 | CR3-C8.md: 1 med |
| C9 | SimpleContinuous and shared chain helpers | 8 | +1099/-141 | DONE 2026-12-01 | CR3-C9.md: 1 med |
| C10 | ScaledHedged and ExperimentalScaled | 2 | +2296/-138 | DONE 2026-12-01 | CR3-C10.md: 1 med (shared with C9-1), 1 low |
| C11 | Other strategies and strategy plumbing | 21 | +631/-125 | DONE 2026-12-01 | CR3-C11.md: 1 med, 2 low |
| C12 | Data process, tick store, IPC, config validation, model | 12 | +379/-18 | DONE 2026-12-01 | CR3-C12.md: none |
| C13 | Server, routes, auth, users, levels, contractors, research portal | 26 | +787/-747 | DONE 2026-12-01 | CR3-C13.md: 1 low |
| C14 | Employees, salary, email, PDFs, removed payout/invoice code, templates, tools | 34 | +685/-2758 | DONE 2026-12-01 | CR3-C14.md: 1 low |
| C15 | Frontend | 37 | +1457/-1281 | DONE 2026-12-01 | CR3-C15.md: 2 low |
| C16 | Scripts, package.json, ignore/env example, config.yml (range + working tree), cloudflare worker, .claude skills, docs vs rules | 20 | +1105/-136 | DONE 2026-12-01 | CR3-C16.md: 1 low |
| C17 | Tests (only where they hide or misstate behaviour) and test helpers | 73 | +4965/-335 | DONE 2026-12-01 | CR3-C17.md: none (targeted; most new test bodies not read) |

## File list check
307 changed files outside data/ and public/ = 293 in chunks + 14 documentation files (not source, not reviewed as code). 154 non-test files under src/. Checked by script: no file missing, no file in two chunks.

### C1 - Order bookkeeping, owners, order keys, realized reconcile, never-short, locked sells, mirror
- `src/processes/order/bookkeeping.ts` (+424/-103)
- `src/processes/order/orderOwners.ts` (+106/-32)
- `src/processes/order/neverShortClass.ts` (+52/-0)
- `src/processes/order/lockedSells.ts` (+13/-10)
- `src/processes/order/mirror.ts` (+5/-2)
- `src/util/orderKey.ts` (+83/-0)
- `src/util/realizedReconcile.ts` (+114/-0)
- `src/tools/reconcileRealized.ts` (+147/-0)

### C2 - Order process core: dispatch, executor base, chunked orders, protection, exits, paper, stop sells
- `src/processes/orderProcess.ts` (+157/-168)
- `src/ipc/orderProtocol.ts` (+18/-1)
- `src/processes/lockAllProfits.ts` (+25/-0)
- `src/processes/order/BrokerExecutor.ts` (+54/-17)
- `src/processes/order/brokerExecutors.ts` (+16/-4)
- `src/processes/order/chunkedOrder.ts` (+39/-23)
- `src/processes/order/attachProtection.ts` (+61/-11)
- `src/processes/order/entryExits.ts` (+53/-7)
- `src/processes/order/exitMonitor.ts` (+50/-34)
- `src/processes/order/paperExecutor.ts` (+25/-11)
- `src/processes/order/priceBook.ts` (+91/-0)
- `src/processes/order/stopSell.ts` (+143/-0)
- `src/processes/order/waitedBuys.ts` (+66/-0)

### C3 - Kite executor, client, GTT release, Kite pending tracker
- `src/processes/order/kiteExecutor.ts` (+629/-200)
- `src/processes/order/gttRelease.ts` (+314/-0)
- `src/processes/order/pendingLimitOrders.ts` (+9/-0)
- `src/kite/Kite.ts` (+76/-25)

### C4 - ANT executor, client, contract master, ANT pending tracker
- `src/processes/order/antExecutor.ts` (+197/-127)
- `src/processes/order/pendingAntLimitOrders.ts` (+9/-0)
- `src/ant/ANT.ts` (+63/-15)
- `src/ant/AntContractMaster.ts` (+2/-1)

### C5 - Breeze executor, client, Breeze pending tracker
- `src/processes/order/breezeExecutor.ts` (+197/-125)
- `src/processes/order/breezePendingLimitOrders.ts` (+25/-0)
- `src/breeze/Breeze.ts` (+61/-17)

### C6 - Prism executor, generic pending tracker, broker retry/queue/fill-wait helpers
- `src/processes/order/prismExecutor.ts` (+122/-51)
- `src/processes/order/pendingPrismLimitOrders.ts` (+9/-0)
- `src/processes/order/pendingOrderTracker.ts` (+90/-6)
- `src/processes/order/pendingTrackers.ts` (+14/-6)
- `src/prism.ts` (+13/-2)
- `src/prism/RestAPI.ts` (+1/-0)
- `src/util/brokerRetry.ts` (+126/-0)
- `src/util/brokerOrderQueue.ts` (+42/-0)
- `src/util/fillWait.ts` (+51/-5)
- `src/util/notPlaced.ts` (+10/-1)

### C7 - Lock profits, locked (clicked-price) entries / square-offs / order list
- `src/processes/order/lockProfits.ts` (+263/-0)
- `src/processes/order/lockProfitsWiring.ts` (+83/-0)
- `src/processes/order/lockedEntry.ts` (+365/-0)
- `src/processes/order/lockedOrders.ts` (+215/-0)
- `src/processes/order/lockedSquareOff.ts` (+267/-0)

### C8 - Strategies-process monitors: global/combined max profit, marks, order client, latches, trip helpers
- `src/processes/strategiesProcess.ts` (+38/-13)
- `src/processes/strategies/globalMaxProfit.ts` (+127/-28)
- `src/processes/strategies/combinedMaxProfit.ts` (+99/-0)
- `src/processes/strategies/markPrice.ts` (+101/-0)
- `src/processes/strategies/restingMarks.ts` (+50/-0)
- `src/processes/strategies/duplicateFill.ts` (+15/-0)
- `src/processes/strategies/OrderClient.ts` (+60/-19)
- `src/strategy/globalMaxProfitLatch.ts` (+54/-9)
- `src/strategy/effectiveMaxProfit.ts` (+2/-2)
- `src/strategy/maxProfitLock.ts` (+18/-9)
- `src/strategy/finiteGuard.ts` (+5/-2)
- `src/strategy/PnlStop.ts` (+3/-2)
- `src/strategy/resetTrip.ts` (+38/-0)

### C9 - SimpleContinuous and shared chain helpers
- `src/strategy/SimpleContinuousStrategy.ts` (+639/-128)
- `src/strategy/unconfirmedBuy.ts` (+41/-0)
- `src/strategy/restingCover.ts` (+85/-0)
- `src/strategy/legExit.ts` (+131/-0)
- `src/strategy/chainFollowUp.ts` (+46/-0)
- `src/strategy/dayRollover.ts` (+123/-0)
- `src/strategy/platformSells.ts` (+25/-13)
- `src/strategy/insufficientFunds.ts` (+9/-0)

### C10 - ScaledHedged and ExperimentalScaled
- `src/strategy/ScaledHedgedStrategy.ts` (+566/-138)
- `src/strategy/ExperimentalScaledStrategy.ts` (+1730/-0)

### C11 - Other strategies and strategy plumbing
- `src/strategy/LimitEntryStrategy.ts` (+189/-41)
- `src/strategy/RecommendationStrategy.ts` (+69/-14)
- `src/strategy/RuleBasedStrategy.ts` (+74/-15)
- `src/strategy/LegManager.ts` (+97/-32)
- `src/strategy/LegBrokerOps.ts` (+3/-3)
- `src/strategy/ContinuousStrategy.ts` (+1/-0)
- `src/strategy/BulkPcrStrategy.ts` (+58/-4)
- `src/strategy/ExpiryStrategy.ts` (+47/-6)
- `src/strategy/HourlyStrategy.ts` (+2/-1)
- `src/strategy/RateOfChangeStrategy.ts` (+5/-3)
- `src/strategy/SentimentStrategy.ts` (+7/-2)
- `src/strategy/SupportResistanceStrategy.ts` (+5/-2)
- `src/strategy/FrontendStrategy.ts` (+13/-0)
- `src/strategy/strategies.ts` (+14/-1)
- `src/strategy/StrategyFactory.ts` (+4/-0)
- `src/strategy/strategy.ts` (+4/-0)
- `src/util/strategyInstances.ts` (+1/-0)
- `src/util/entryStart.ts` (+1/-1)
- `src/util/buyBudget.ts` (+17/-0)
- `src/util/calculatedStop.ts` (+11/-0)
- `src/util/sequence.ts` (+9/-0)

### C12 - Data process, tick store, IPC, config validation, model
- `src/processes/dataProcess.ts` (+9/-1)
- `src/processes/data/AntDataStream.ts` (+20/-0)
- `src/processes/data/BreezeDataStream.ts` (+2/-0)
- `src/processes/data/TickStore.ts` (+264/-0)
- `src/ipc/DataLink.ts` (+1/-1)
- `src/ipc/jsonLines.ts` (+4/-8)
- `src/util/tickKey.ts` (+36/-0)
- `src/prism/AppConfig.ts` (+3/-1)
- `src/prism/ConfigService.ts` (+2/-1)
- `src/prism/configValidation.ts` (+34/-4)
- `src/prism/percentConfig.ts` (+1/-1)
- `src/model/model.ts` (+3/-1)

### C13 - Server, routes, auth, users, levels, contractors, research portal
- `src/server.ts` (+14/-11)
- `src/user.ts` (+26/-100)
- `src/accountDeletion.ts` (+10/-7)
- `src/successfulWeeks.ts` (+16/-4)
- `src/levelGate.ts` (+2/-1)
- `src/levelLimits.ts` (+42/-7)
- `src/levelRules.ts` (+1/-1)
- `src/levelTable.ts` (+4/-28)
- `src/levelUpgrade.ts` (+9/-41)
- `src/contractors/order.ts` (+15/-6)
- `src/contractors/rateLimit.ts` (+2/-0)
- `src/routes/auth.ts` (+44/-4)
- `src/routes/demoLease.ts` (+8/-0)
- `src/routes/levels.ts` (+3/-7)
- `src/routes/ownerContractors.ts` (+2/-1)
- `src/routes/payouts.ts` (+0/-320)
- `src/routes/priceFeed.ts` (+209/-0)
- `src/routes/salaries.ts` (+48/-0)
- `src/routes/session.ts` (+1/-1)
- `src/routes/status.ts` (+46/-0)
- `src/routes/streams.ts` (+29/-2)
- `src/routes/trading.ts` (+183/-72)
- `src/routes/users.ts` (+41/-134)
- `src/util/frontendUsers.ts` (+16/-0)
- `src/util/realUser.ts` (+3/-0)
- `src/util/periodInputs.ts` (+13/-0)

### C14 - Employees, salary, email, PDFs, removed payout/invoice code, templates, tools
- `src/employee.ts` (+151/-0)
- `src/employeeFiles.ts` (+31/-0)
- `src/employer.ts` (+4/-0)
- `src/salary.ts` (+145/-0)
- `src/salaryAmounts.ts` (+45/-0)
- `src/salarySlip.ts` (+112/-0)
- `src/offerLetter.ts` (+110/-0)
- `src/pdfLayout.ts` (+26/-0)
- `src/eodEmail.ts` (+4/-70)
- `src/eodPdf.ts` (+2/-38)
- `src/mailer.ts` (+0/-47)
- `src/mailStorage.ts` (+4/-51)
- `src/payout.ts` (+0/-597)
- `src/invoiceRule.ts` (+0/-75)
- `src/legalPdf.ts` (+0/-189)
- `src/tax.ts` (+0/-23)
- `src/upgradeEmail.ts` (+0/-65)
- `src/welcomeEmail.ts` (+0/-104)
- `src/util/amountInWords.ts` (+19/-0)
- `src/tools/makeSalarySlips.ts` (+23/-0)
- `src/tools/checkInvoices.ts` (+0/-17)
- `src/tools/extractLegal.ts` (+0/-43)
- `src/tools/makeLevelTerms.ts` (+0/-24)
- `src/tools/sendWelcomeEmails.ts` (+0/-27)
- `src/tools/ruleBacktest/verify.ts` (+8/-9)
- `templates/eodEmail.html` (+1/-1)
- `templates/legal/privacy.json` (+0/-424)
- `templates/legal/terms.json` (+0/-857)
- `templates/payoutPaidEmail.html` (+0/-14)
- `templates/payoutPaidEmail.subject.txt` (+0/-1)
- `templates/upgradeEmail.html` (+0/-23)
- `templates/upgradeEmail.subject.txt` (+0/-1)
- `templates/welcomeEmail.html` (+0/-57)
- `templates/welcomeEmail.subject.txt` (+0/-1)

### C15 - Frontend
- `frontend/frontEnd.md` (+6/-0)
- `frontend/src/App.css` (+1/-0)
- `frontend/src/App.tsx` (+5/-4)
- `frontend/src/components/AccountLevelCard.tsx` (+5/-8)
- `frontend/src/components/AdminStatus.tsx` (+69/-0)
- `frontend/src/components/ChangePasswordCard.tsx` (+53/-0)
- `frontend/src/components/FlashSettingsModal.tsx` (+1/-1)
- `frontend/src/components/LevelRequestsPanel.tsx` (+3/-2)
- `frontend/src/components/LevelTable.tsx` (+2/-3)
- `frontend/src/components/LockProfitsButton.tsx` (+92/-0)
- `frontend/src/components/MySalary.tsx` (+45/-0)
- `frontend/src/components/MyTrades.tsx` (+3/-29)
- `frontend/src/components/NewEmployeeForm.tsx` (+83/-0)
- `frontend/src/components/NiftyTicker.tsx` (+39/-10)
- `frontend/src/components/NotificationBell.tsx` (+5/-3)
- `frontend/src/components/OrderEntry.tsx` (+61/-26)
- `frontend/src/components/OrderNotices.tsx` (+24/-0)
- `frontend/src/components/PendingBuyCard.tsx` (+54/-0)
- `frontend/src/components/PositionCard.tsx` (+101/-52)
- `frontend/src/components/ReleaseSalaries.tsx` (+161/-0)
- `frontend/src/components/SalaryStructureModal.tsx` (+52/-0)
- `frontend/src/components/TradeTables.tsx` (+3/-2)
- `frontend/src/components/TradingFaq.tsx` (+4/-2)
- `frontend/src/context/AuthContext.tsx` (+19/-9)
- `frontend/src/context/TradingContext.tsx` (+37/-32)
- `frontend/src/context/useLockedOrders.ts` (+262/-0)
- `frontend/src/pages/AdminPage.tsx` (+77/-452)
- `frontend/src/pages/LandingPage.tsx` (+3/-2)
- `frontend/src/pages/LoginPage.tsx` (+56/-0)
- `frontend/src/pages/OwnerPage.tsx` (+4/-7)
- `frontend/src/pages/PayoutPaymentPage.tsx` (+0/-180)
- `frontend/src/pages/ProfilePage.tsx` (+38/-443)
- `frontend/src/pages/TradingPage.tsx` (+23/-11)
- `frontend/src/utils/orderErrorText.ts` (+25/-0)
- `frontend/src/utils/period.ts` (+0/-3)
- `frontend/src/utils/salary.ts` (+39/-0)
- `frontend/src/utils/userLabel.ts` (+2/-0)

### C16 - Scripts, package.json, ignore/env example, config.yml (range + working tree), cloudflare worker, .claude skills, docs vs rules
- `.claude/agents/trader.md` (+195/-0)
- `.claude/skills/monitor-strategies/SKILL.md` (+7/-5)
- `.claude/skills/recommend/SKILL.md` (+3/-2)
- `scripts/check-dist-fresh.js` (+161/-0)
- `scripts/claude/README.md` (+9/-0)
- `scripts/claude/isolated-test.sh` (+36/-0)
- `scripts/claude/non-platform-fills.js` (+55/-0)
- `scripts/migrate-broker-order-keys.js` (+82/-0)
- `scripts/migrate-order-owners-index.js` (+62/-0)
- `scripts/monitor-bulkpcr-events.sh` (+2/-0)
- `scripts/monitor-strategies-alerts.sh` (+7/-1)
- `scripts/repair-dropped-ant-fill-2026-11-25.js` (+109/-0)
- `scripts/strategy-status.sh` (+237/-122)
- `scripts/ticks-query.js` (+73/-0)
- `scripts/trades-summary-dump.js` (+17/-1)
- `scripts/trades-summary.py` (+12/-0)
- `package.json` (+3/-4)
- `.gitignore` (+1/-0)
- `.env.example` (+1/-1)
- `config.yml` (+33/-0)

### C17 - Tests (only where they hide or misstate behaviour) and test helpers
- `src/test/antEmptyPositions.test.ts` (+96/-0)
- `src/test/antManualBuyNoBracket.test.ts` (+83/-0)
- `src/test/breezeNoRecordAlert.test.ts` (+28/-0)
- `src/test/breezeOrderTerminal.test.ts` (+65/-0)
- `src/test/breezeUnsettledSell.test.ts` (+57/-0)
- `src/test/brokerOrderKeyScripts.test.ts` (+100/-0)
- `src/test/buyOrderIds.test.ts` (+33/-0)
- `src/test/chainLostFollowUp.test.ts` (+151/-0)
- `src/test/combinedMaxProfit.test.ts` (+33/-0)
- `src/test/configValidation.test.ts` (+9/-1)
- `src/test/continuousStrategyTest.ts` (+7/-3)
- `src/test/contractorRouteFence.test.ts` (+4/-3)
- `src/test/dayRolloverPlatformSells.test.ts` (+353/-0)
- `src/test/demoLease.test.ts` (+8/-1)
- `src/test/employeeAuth.test.ts` (+170/-0)
- `src/test/eodEmail.test.ts` (+21/-9)
- `src/test/exitLevelsPersist.test.ts` (+35/-0)
- `src/test/experimentalScaled.test.ts` (+257/-0)
- `src/test/expiryStrategy.test.ts` (+1/-0)
- `src/test/fakeDb.ts` (+1/-0)
- `src/test/fakeMongoMatch.ts` (+20/-0)
- `src/test/fillDoubleBooking.test.ts` (+1/-0)
- `src/test/fillIdBrokerScope.test.ts` (+67/-0)
- `src/test/foreignSellBookingBrokers.test.ts` (+16/-0)
- `src/test/foreignSellBookingEvents.test.ts` (+2/-2)
- `src/test/frontendStrategy.test.ts` (+47/-0)
- `src/test/gttRelease.test.ts` (+64/-0)
- `src/test/insufficientFundsNoRetry.test.ts` (+218/-0)
- `src/test/insufficientFundsReason.test.ts` (+50/-0)
- `src/test/invoiceRule.test.ts` (+0/-73)
- `src/test/legPendingReEntries.test.ts` (+14/-0)
- `src/test/levelGate.test.ts` (+5/-3)
- `src/test/levelLimits.test.ts` (+25/-15)
- `src/test/levelTable.test.ts` (+5/-11)
- `src/test/levelUpgrade.test.ts` (+9/-21)
- `src/test/limitEntryStrategies.test.ts` (+76/-2)
- `src/test/lockProfits.test.ts` (+320/-0)
- `src/test/mailStorage.test.ts` (+11/-24)
- `src/test/manualBuyLossCap.test.ts` (+28/-10)
- `src/test/markPrice.test.ts` (+70/-0)
- `src/test/maxProfitLock.test.ts` (+10/-4)
- `src/test/neverShortSameContract.test.ts` (+160/-0)
- `src/test/nonFinitePnl.test.ts` (+3/-2)
- `src/test/orderKeyBrokerPrefix.test.ts` (+178/-0)
- `src/test/orderOwnersBrokerScope.test.ts` (+146/-0)
- `src/test/orderThrottle.test.ts` (+71/-0)
- `src/test/orderTimeoutBudget.test.ts` (+6/-2)
- `src/test/payoutRules.test.ts` (+0/-20)
- `src/test/prismUnsettledSell.test.ts` (+38/-0)
- `src/test/profitCooldown.test.ts` (+2/-0)
- `src/test/realizedReconcile.test.ts` (+70/-0)
- `src/test/replayFixes.test.ts` (+15/-1)
- `src/test/reprotectToBudget.test.ts` (+132/-0)
- `src/test/restingCoverMaxProfit.test.ts` (+236/-0)
- `src/test/reviewFixesBookkeepingGtt.test.ts` (+35/-4)
- `src/test/reviewFixesProtectionUnresolved.test.ts` (+64/-14)
- `src/test/ruleBasedBroker.test.ts` (+88/-0)
- `src/test/salary.test.ts` (+178/-0)
- `src/test/sampleEmployee.ts` (+6/-0)
- `src/test/serverCoreFixes.test.ts` (+3/-3)
- `src/test/simpleContinuousMissedSellFill.test.ts` (+104/-0)
- `src/test/simpleContinuousPendingHedge.test.ts` (+96/-0)
- `src/test/simpleContinuousStopLastLeg.test.ts` (+71/-0)
- `src/test/simpleSlDistance.test.ts` (+104/-0)
- `src/test/singleRetry.test.ts` (+45/-0)
- `src/test/statusApi.test.ts` (+92/-0)
- `src/test/strategyPnlMarks.test.ts` (+50/-0)
- `src/test/targetStopEdit.test.ts` (+133/-0)
- `src/test/tempMongo.ts` (+19/-0)
- `src/test/tickStore.test.ts` (+114/-0)
- `src/test/unresolvedEntryBuyTracked.test.ts` (+136/-0)
- `src/test/upgradeEmail.test.ts` (+0/-50)
- `src/test/welcomeEmail.test.ts` (+0/-57)

### Not chunked: documentation
- `ToDo.md`
- `docs/README.md`
- `docs/architecture/API.md`
- `docs/architecture/Architecture.md`
- `docs/architecture/current-state.md`
- `docs/guides/RuleBasedStrategy.md`
- `docs/guides/onboarding-user.md`
- `docs/guides/strategies.md`
- `docs/guides/trader.md`
- `docs/review/CODE_REVIEW_2_PROGRESS.md`
- `docs/status/feature.md`
- `docs/status/security.md`
- `docs/superpowers/specs/2026-11-30-employees-design.md`
- `open-review-items.md`
