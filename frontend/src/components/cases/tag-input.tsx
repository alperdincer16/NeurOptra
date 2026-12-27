'use client';
import { X } from 'lucide-react';
import { useId, useState } from 'react';

const clean = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 40);

/** Tags as removable words. Enter or a comma adds one, Backspace in the empty field removes the last. */
export function TagInput({ value, onChange, label, hint }: { value: string[]; onChange: (tags: string[]) => void; label: string; hint?: string }) {
  const id = useId();
  const [draft, setDraft] = useState('');
  const add = (text: string) => {
    const found = text.split(',').map(clean).filter(Boolean);
    const next = [...value];
    for (const tag of found) if (!next.some((other) => other.toLowerCase() === tag.toLowerCase())) next.push(tag);
    if (next.length !== value.length) onChange(next.slice(0, 20));
    setDraft('');
  };
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-[13px] font-medium">{label}<span className="ml-1.5 font-normal text-faint">optional</span></label>
      <div className="control flex h-auto min-h-9 flex-wrap items-center gap-1.5 py-1.5 has-[:focus-visible]:border-accent has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-1 has-[:focus-visible]:outline-accent">
        {value.map((tag) => (
          <span key={tag} className="inline-flex items-center gap-1 rounded-sm bg-raised py-px pl-1.5 pr-0.5 text-[13px]">
            {tag}
            <button type="button" aria-label={`Remove tag ${tag}`} className="rounded-sm p-0.5 text-faint hover:text-text" onClick={() => onChange(value.filter((other) => other !== tag))}>
              <X size={12} aria-hidden />
            </button>
          </span>
        ))}
        <input
          id={id}
          value={draft}
          aria-describedby={hint ? `${id}-note` : undefined}
          className="min-w-24 flex-1 bg-transparent text-sm outline-none"
          onChange={(event) => (event.target.value.includes(',') ? add(event.target.value) : setDraft(event.target.value))}
          onBlur={() => draft && add(draft)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && draft.trim()) {
              event.preventDefault();
              add(draft);
            } else if (event.key === 'Backspace' && !draft && value.length) onChange(value.slice(0, -1));
          }}
        />
      </div>
      {hint && <p id={`${id}-note`} className="mt-1 text-[13px] text-faint">{hint}</p>}
    </div>
  );
}
