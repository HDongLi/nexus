/**
 * @nexus/ontology 唯一出口（2026-12-12 T-0133，设计 §2.1）。
 * 零业务依赖企业纯粹客观事实本体协议包：规范实体 URI（nx://<type>/<id>）、6 类 O2O 关系谓词、
 * 延续体生命周期状态与 3 级工具客观物理可变性。
 */
export {
  ONTOLOGY_LIFECYCLE_STATES,
  ONTOLOGY_LIFECYCLE_STATE_LABELS,
  ONTOLOGY_OBJECT_TYPES,
  ONTOLOGY_OBJECT_TYPE_LABELS,
  ONTOLOGY_RELATIONS,
  ONTOLOGY_RELATION_LABELS,
  ONTOLOGY_TOOL_MUTABILITIES,
  ONTOLOGY_TOOL_MUTABILITY_LABELS,
  isOntologyLifecycleState,
  isOntologyObjectType,
  isOntologyRelation,
  isOntologyToolMutability,
  ontologyLifecycleStateSchema,
  ontologyObjectTypeSchema,
  ontologyRelationSchema,
  ontologyToolMutabilitySchema,
  type OntologyLifecycleState,
  type OntologyObjectType,
  type OntologyRelation,
  type OntologyToolMutability,
} from "./types.ts";

export {
  ONTOLOGY_OBJECT_ID_MAX_LENGTH,
  ONTOLOGY_URI_PREFIX,
  formatOntologyUri,
  isOntologyUri,
  ontologyUriSchema,
  parseOntologyUri,
  tryFormatOntologyUri,
  type OntologyUri,
  type ParseOntologyUriFailure,
  type ParseOntologyUriResult,
  type ParseOntologyUriSuccess,
} from "./uri.ts";
