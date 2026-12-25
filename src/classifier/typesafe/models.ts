/**
 * The one place MM3 names a Jev version: which one is pinned, and what each one costs. A version bump edits this
 * file only (`npm run jev -- check` compares it with TypeSafe's published list; `npm run jev -- trial` is how a new
 * version earns the pin). A model with no row here has no rate, so its cost would go unreported.
 */
interface JevModel {
  readonly id: string;
  /** Dollars per million input tokens, the standard rate (output is free). A launch discount is never recorded here:
   *  it ends without notice in the code, and an estimate that is briefly too high still keeps a dollar cap honest. */
  readonly inputPerMTok: number;
  /** The date TypeSafe guarantees the version until, when it gives one. */
  readonly supportedUntil?: string;
}

/** Oldest first, from docs.typesafe.ai/models.md (read 2026-12-25). Keep a retired pin's row: old ledgers still price with it. */
export const JEV_MODELS: readonly JevModel[] = [
  { id: 'jev-1.13.0', inputPerMTok: 0.042 },
  { id: 'jev-1.14.0', inputPerMTok: 0.042 },
  { id: 'jev-1.16.0', inputPerMTok: 0.042, supportedUntil: '2028-12-16' },
];

/** The version every run uses unless JEV_MODEL or config.yaml's `model:` names another. */
export const PINNED_MODEL = 'jev-1.16.0';
