import { hssc } from './hssc.ts';
import { sarkariresultComCm } from './sarkariresult-com-cm.ts';
import type { SourceAdapter } from './types.ts';
import { upsc } from './upsc.ts';

/** Keyed by source id. A source without an entry is registered for status only. */
export const ADAPTERS: Readonly<Record<string, SourceAdapter>> = {
  upsc,
  hssc,
  'sarkariresult-com-cm': sarkariresultComCm,
};
