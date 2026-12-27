import clsx from 'clsx';
import type { ReactNode } from 'react';
import type { ArticleSection } from '@/components/shell/article';
import { ScrollBox } from '@/components/shell/scroll-box';

export interface HelpTopic {
  slug: string;
  title: string;
  /** One line for the list of topics */
  summary: string;
  intro: ReactNode;
  sections: ArticleSection[];
}

/** A table inside running text. The first column names the row. */
export function HelpTable({ head, rows, nameWidth, className }: { head: string[]; rows: ReactNode[][]; /** Same width of the first column in tables that follow each other */ nameWidth?: string; className?: string }) {
  return (
    <ScrollBox label={head.join(', ')} className={clsx('mt-4', className)}>
      <table className={clsx('w-full text-sm', head.length > 2 && 'min-w-[30rem]')}>
        <thead>
          <tr className="border-b border-line">{head.map((title, i) => <th key={title} scope="col" style={i === 0 ? { width: nameWidth } : undefined} className="py-2 pr-5 text-left font-medium text-text">{title}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-b border-line align-top last:border-b-0">
              {row.map((cell, j) => (j === 0 ? <th key={j} scope="row" className="py-2 pr-5 text-left font-medium text-text">{cell}</th> : <td key={j} className="py-2 pr-5">{cell}</td>))}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollBox>
  );
}

/** Something that leads to wrong conclusions when it is overlooked. */
export const Caution = ({ children }: { children: ReactNode }) => <div className="mt-4 border-l-2 border-warn pl-4 [&>p:first-child]:mt-0">{children}</div>;
