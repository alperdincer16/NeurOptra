import type { ReactNode } from 'react';
import { statement, STATEMENTS, type Statement } from '@/lib/site-config';
import { FillIn } from './article';

/** Text of the operator from the settings of the installation; until it is set, a marked gap that names the setting. */
export function OperatorText({ of, children }: { of: Statement; children: ReactNode }) {
  const text = statement(of);
  return text ? <span className="whitespace-pre-line break-words">{text}</span> : <FillIn>{children}, set as {STATEMENTS[of]}</FillIn>;
}

/** Only while one of these passages is still missing. */
export const OperatorNotice = ({ of }: { of: Statement[] }) => of.every(statement) ? null : (
  <div className="mt-6 border-l-2 border-warn pl-4 text-[15px] text-dim">
    NeurOptra is run by the institution that installed it, not by its developers. Passages marked <FillIn>like this</FillIn> must be completed by that institution before the page is valid.
  </div>
);
