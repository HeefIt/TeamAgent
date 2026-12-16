import type { Actor } from '../../core/authz.js';
import type { CommandContext } from '../../core/command.js';
import type { Queryable } from '../../core/db.js';
import type { RiskCandidateView } from '../riskAssist/candidates.js';
import type { SuggestionKind, SuggestionRow } from './schema.js';

type DeciderResolver = (q: Queryable, s: SuggestionRow) => Promise<string[]>;
type SuggestionAcceptor = (
  c: CommandContext,
  s: SuggestionRow,
  adjusted: unknown | null,
) => Promise<void>;
type EvidenceAccess = (
  q: Queryable,
  actor: Actor,
  evidenceIds: string[],
) => Promise<boolean>;
type SuggestionView = (
  q: Queryable,
  actor: Actor,
  s: SuggestionRow,
) => Promise<{
  links?: Map<string, string>;
  extra?: Record<string, unknown> & { riskCandidate?: RiskCandidateView };
}>;

const deciders = new Map<SuggestionKind, DeciderResolver>();
const acceptors = new Map<SuggestionKind, SuggestionAcceptor>();
const evidenceAccess = new Map<SuggestionKind, EvidenceAccess>();
const views = new Map<SuggestionKind, SuggestionView>();

// 有意允许后注册覆盖；各业务模块负责注册，框架不猜测业务归属或依据权限。
export function registerDeciderResolver(
  kind: SuggestionKind,
  f: DeciderResolver,
): void {
  deciders.set(kind, f);
}
export function registerSuggestionAcceptor(
  kind: SuggestionKind,
  f: SuggestionAcceptor,
): void {
  acceptors.set(kind, f);
}
export function registerEvidenceAccess(
  kind: SuggestionKind,
  f: EvidenceAccess,
): void {
  evidenceAccess.set(kind, f);
}
export function registerSuggestionView(
  kind: SuggestionKind,
  f: SuggestionView,
): void {
  views.set(kind, f);
}
export function suggestionHandlers(kind: SuggestionKind) {
  return {
    resolveDeciders: deciders.get(kind),
    accept: acceptors.get(kind),
    canReadEvidence: evidenceAccess.get(kind),
    view: views.get(kind),
  };
}
