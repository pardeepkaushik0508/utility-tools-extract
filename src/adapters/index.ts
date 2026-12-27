import { gssc } from './gssc.ts';
import { hssc } from './hssc.ts';
import { mcc } from './mcc.ts';
import { nsp } from './nsp.ts';
import { sarkariresultComCm } from './sarkariresult-com-cm.ts';
import { sarkariresultCom } from './sarkariresult-com.ts';
import type { SourceAdapter } from './types.ts';
import { upsc } from './upsc.ts';

/** Keyed by source id. A source without an entry is registered for status only. */
export const ADAPTERS: Readonly<Record<string, SourceAdapter>> = {
  upsc,
  hssc,
  gssc,
  mcc,
  nsp,
  'sarkariresult-com-cm': sarkariresultComCm,
  'sarkariresult-com': sarkariresultCom,
};
