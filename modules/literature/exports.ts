export { LiteratureError, isUniqueViolation, literatureErrorCodes } from "./codes.ts";
export { classifyCausalLayer, inferEventSeverity } from "./correlator.ts";
export {
  CASE_PHASE_TRANSITIONED,
  CASE_TAGGED,
  CASE_TAXONOMY_UPDATED,
  TELEMETRY_INGESTED,
  TOKEN_CREATED,
  TOKEN_REVOKED,
  TOKEN_ROTATED,
  TOKEN_UPDATED,
  casePhaseTransitionedPayload,
  caseTaxonomyUpdatedPayload,
  literatureEventNames,
  payloadSchemas,
} from "./events.ts";
export type {
  CasePhaseTransitionedPayload,
  CaseTaggedPayload,
  CaseTaxonomyUpdatedPayload,
  LiteratureTokenChanges,
  TelemetryIngestedPayload,
} from "./events.ts";
export type { AuthenticatedLiteratureToken, IngestOutcome } from "./ingest.ts";
export {
  MAX_CASE_BUSINESS_DOMAINS,
  computeLiteraturePhaseMatrix,
  emptyLiteraturePhaseMatrix,
  mergeCalibratedBusinessDomains,
  mergeCaseDomainsOnEntry,
  normalizeBusinessDomains,
  type LiteraturePhaseMatrix,
  type MergeCaseDomainsInput,
  type PhaseTransitionCountPair,
} from "./phase-matrix.ts";
export {
  countPhaseAndDomainFacets,
  recordPhaseTransitionEntry,
  type PhaseAndDomainFacetsResult,
  type RecordPhaseTransitionEntryInput,
} from "./repo-phase.ts";
export { createLiteratureTaxonomyRepo, type LiteratureTaxonomyRepo } from "./repo-taxonomy.ts";
export { createLiteratureTokensRepo } from "./repo-tokens.ts";
export type {
  LiteratureTokenPatch,
  LiteratureTokenUsageUpdate,
  LiteratureTokensRepo,
} from "./repo-tokens.ts";
export { createLiteratureRepo } from "./repo.ts";
export type {
  LiteratureProjectScope,
  LiteratureRepo,
  SearchLiteratureCasesFilter,
  UpsertCaseForEntryInput,
  UpsertCaseOnEntryOutcome,
} from "./repo.ts";
export {
  ingestExternalEventCompatRoute,
  ingestLiteratureEventRoute,
  literatureIngestContract,
} from "./routes-ingest.ts";
export {
  getLiteratureFacetsRoute,
  literatureContract,
  updateLiteratureCaseTaxonomyRoute,
} from "./routes.ts";
export {
  literatureCaseFeedbacks,
  literatureCaseObjects,
  literatureCases,
  literatureCursors,
  literatureEntries,
  literatureSourceTokens,
} from "./schema.ts";
export type {
  LiteratureCaseFeedbackRow,
  LiteratureCaseObjectRow,
  LiteratureCaseRow,
  LiteratureCursorRow,
  LiteratureEntryRow,
  LiteratureSourceTokenRow,
  NewLiteratureCaseFeedbackRow,
  NewLiteratureCaseObjectRow,
  NewLiteratureCaseRow,
  NewLiteratureCursorRow,
  NewLiteratureEntryRow,
  NewLiteratureSourceTokenRow,
} from "./schema.ts";
export {
  businessDomainFacetItemSchema,
  caseObjectTypeSchema,
  getLiteratureFacetsQuery,
  getLiteratureFacetsResponse,
  ingestCaseObjectSchema,
  intentGenreFacetsSchema,
  intentGenreSchema,
  literatureCaseObjectViewSchema,
  literaturePhaseMatrixSchema,
  objectTypeFacetsSchema,
  toLiteratureCaseObjectView,
  updateLiteratureCaseTaxonomyRequest,
  verdictFacetsSchema,
  type BusinessDomainFacetItem,
  type GetLiteratureFacetsQuery,
  type IngestCaseObjectInput,
  type IntentGenreFacets,
  type LiteratureCaseObjectView,
  type LiteratureFacetsView,
  type LiteraturePhaseMatrixView,
  type ObjectTypeFacets,
  type UpdateLiteratureCaseTaxonomyInput,
  type VerdictFacets,
} from "./schemas-taxonomy.ts";
export {
  DAILY_LIMIT_MAX,
  DAILY_LIMIT_MIN,
  LITERATURE_SOURCE_PATTERN,
  RATE_LIMIT_PER_MINUTE_MAX,
  RATE_LIMIT_PER_MINUTE_MIN,
  causalLayerSchema,
  feedbackVerdictSchema,
  ingestLiteratureEventRequest,
  ingestLiteratureEventResponse,
  literatureCaseSummarySchema,
  literatureEntryViewSchema,
  literatureSeveritySchema,
  literatureTokenSchema,
  toLiteratureCaseFeedbackView,
  toLiteratureCaseSummary,
  toLiteratureEntryView,
  toLiteratureTokenView,
  updateLiteratureCaseTaxonomyResponse,
} from "./schemas.ts";
export type {
  CausalLayer,
  CreateLiteratureTokenInput,
  FeedbackVerdict,
  FeedbackVerdictFilter,
  IngestLiteratureEventInput,
  IngestLiteratureEventResponse,
  ListLiteratureCasesQuery,
  LiteratureCaseFeedbackView,
  LiteratureCaseSummary,
  LiteratureCaseWhyView,
  LiteratureEntryView,
  LiteratureSeverity,
  LiteratureTokenView,
  TagLiteratureCaseFeedbackInput,
  UpdateLiteratureCaseTaxonomyResponse,
  UpdateLiteratureTokenPatch,
} from "./schemas.ts";
export { createLiteratureService } from "./service.ts";
export type { LiteratureService } from "./service.ts";
export {
  DEFAULT_LITERATURE_TUNING,
  DEFAULT_MAX_BODY_BYTES,
  LITERATURE_CONSUMER_NAME,
} from "./shared.ts";
export type {
  LiteratureCaller,
  LiteratureDeps,
  LiteratureInspection,
  LiteratureInspectionHit,
  LiteratureInspectionResult,
  LiteratureLog,
  LiteratureTuning,
} from "./shared.ts";
export * from "./taxonomy.ts";
export {
  LITERATURE_TOKEN_DISPLAY_PREFIX_LENGTH,
  LITERATURE_TOKEN_MAX_LENGTH,
  LITERATURE_TOKEN_PREFIX,
  LITERATURE_TOKEN_RANDOM_BYTES,
  constantTimeHashEquals,
  extractLiteratureBearerToken,
  hashLiteratureToken,
  isLiteratureTokenSyntaxValid,
  issueLiteratureToken,
} from "./tokens.ts";
export type { IssuedLiteratureToken } from "./tokens.ts";
