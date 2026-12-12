/**
 * index.mjs —— ctxretain 公开 API
 *
 * 保留契约 → 会话日志 → 两层结论（证据层 + 行为层）+ 净收益核算。
 */

export {
  parseSpec,
  parseSpecText,
  validateSpecAgainstCorpus,
  SpecError,
  SPEC_VERSION,
  FACT_KINDS,
  SEVERITIES,
  MATCH_KINDS,
  RECOVERY_MODE_VALUES,
} from './spec.mjs';

export {
  estimateTokens,
  estimateValueTokens,
  extractUsage,
  classifyTokenSource,
  stableStringify,
  PROFILES,
} from './tokens.mjs';

export {
  normalizeForMatch,
  normalizeLoose,
  segment,
  significantTokens,
  coverageAgainst,
  findNegation,
  findAffirmation,
  extractCandidates,
  normalizeFact,
  NEGATION_CN,
  NEGATION_EN,
  AFFIRM_CN,
  AFFIRM_EN,
} from './facts.mjs';

export {
  parseLogText,
  parseSessionLog,
  buildSession,
  normalizeEvent,
  detectCompaction,
  EVENT_KINDS,
} from './log.mjs';

export { checkIntegrity, INTEGRITY_RULES } from './integrity.mjs';

export {
  fingerprintToolCall,
  stripVolatile,
  compareResults,
} from './fingerprint.mjs';

export {
  wilsonInterval,
  confidentlyBelow,
  aggregateRate,
  isSufficientSample,
  Z_95,
} from './stats.mjs';

export {
  VERDICTS,
  VERDICT_SEVERITY,
  DEFAULT_THRESHOLDS,
  factPresence,
  judgeSurvival,
  evaluateSurvival,
  attributeBlame,
  summarizeFindings,
  preContextText,
  postContextText,
} from './survival.mjs';

export {
  computeAccounting,
  computeDirectSaving,
  findInterruptedRefetches,
  groupCallsByFingerprint,
  aggregateAccounting,
  DEFAULT_ACCOUNTING,
} from './accounting.mjs';

export {
  analyzeSession,
  aggregateSessions,
  collectFacts,
  resolveFactValue,
  RULES,
} from './analyze.mjs';

export {
  classifyRecovery,
  factRecoveredIn,
  findRecoveryEvidence,
  normalizeRecoveryMode,
  postCompactionEvidence,
  summarizeRecovery,
  RECOVERY_MODES,
  RECOVERY_STATE,
} from './recover.mjs';

export {
  compareToBaseline,
  createBaseline,
  factFingerprint,
  gateExitCode,
  specFingerprint,
  worstVerdictOf,
  BASELINE_VERSION,
  GATE_VERDICTS,
} from './gate.mjs';

export {
  deriveAssertions,
  exportCases,
  extractLiteralsFromRegex,
  minimalRequiredTokens,
  truncateContext,
  EXPORT_VERSION,
  MAX_CONTEXT_CHARS,
} from './export.mjs';

export { renderText, renderMarkdown, renderJson, renderRules } from './report.mjs';
