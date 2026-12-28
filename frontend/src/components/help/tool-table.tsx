import { Kbd } from '@/components/ui';
import { TOOLS, type ToolInfo } from '@/workstation/tools/catalog';
import { HelpTable } from './parts';

/** Tools of the workstation, taken from its catalog so that names and keys always match. */
export function ToolTable({ groups }: { groups: ToolInfo['group'][] }) {
  return (
    <HelpTable
      nameWidth="11rem"
      head={['Tool', 'What it does', 'Key']}
      rows={TOOLS.filter((tool) => groups.includes(tool.group)).map((tool) => [
        <span key="name" className="inline-flex items-center gap-2 whitespace-nowrap"><tool.icon size={15} aria-hidden className="text-faint" />{tool.label}</span>,
        tool.description,
        tool.shortcut ? <Kbd key="key">{tool.shortcut}</Kbd> : null,
      ])}
    />
  );
}
