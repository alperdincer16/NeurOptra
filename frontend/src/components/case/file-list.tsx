'use client';
import { Check } from 'lucide-react';
import { useState } from 'react';
import { formatBytes, formatPercent } from '@/lib/format';
import type { TransferFile } from '@/lib/uploads';

const ROW = 26;
const VISIBLE = 9;

/** Progress of every file. Only the rows in view exist, because a study can have thousands of files. */
export function FileList({ files }: { files: TransferFile[] }) {
  const [top, setTop] = useState(0);
  const first = Math.max(0, Math.floor(top / ROW) - 4);
  const shown = files.slice(first, first + VISIBLE + 8);
  return (
    <div
      role="group"
      aria-label={`${files.length} files`}
      tabIndex={0}
      className="scroll-slim mt-3 overflow-y-auto border-y border-line text-[13px]"
      style={{ maxHeight: ROW * VISIBLE }}
      onScroll={(event) => setTop(event.currentTarget.scrollTop)}
    >
      <ul className="relative" style={{ height: files.length * ROW }}>
        {shown.map((file, index) => (
          <li key={first + index} aria-posinset={first + index + 1} aria-setsize={files.length} className="absolute inset-x-0 flex items-center gap-3 pr-2" style={{ top: (first + index) * ROW, height: ROW }}>
            <span className="min-w-0 flex-1 truncate" title={file.name} dir="auto">{file.name}</span>
            <span className="num shrink-0 text-xs text-faint">{formatBytes(file.size)}</span>
            <span className="num flex w-11 shrink-0 justify-end text-xs text-dim">
              {file.sent >= file.size ? <Check size={14} aria-label="Sent" className="text-ok" /> : file.sent > 0 ? formatPercent(file.sent / file.size) : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
