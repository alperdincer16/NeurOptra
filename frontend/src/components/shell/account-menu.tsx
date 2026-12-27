'use client';
import { Building2, ChevronDown, CircleHelp, LogOut, Settings } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { Menu, type MenuItem } from '@/components/ui';
import type { User } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { initials } from '@/lib/labels';

export function AccountMenu({ user }: { user: User }) {
  const router = useRouter();
  const signOut = useAuth((s) => s.signOut);
  const items: MenuItem[] = [
    {
      kind: 'label',
      label: (
        <span className="block max-w-56 py-0.5">
          <span className="block truncate text-sm font-medium text-text">{user.full_name}</span>
          <span className="block truncate">{user.email}</span>
          {user.institution && <span className="block truncate">{user.institution.name}</span>}
        </span>
      ),
    },
    { kind: 'separator' },
    { label: 'Settings', icon: <Settings size={15} aria-hidden />, onSelect: () => router.push('/settings') },
    ...(user.role === 'admin' ? [{ label: 'Administration', icon: <Building2 size={15} aria-hidden />, onSelect: () => router.push('/admin') }] : []),
    { label: 'Help', icon: <CircleHelp size={15} aria-hidden />, onSelect: () => router.push('/help') },
    { kind: 'separator' },
    { label: 'Sign out', icon: <LogOut size={15} aria-hidden />, onSelect: () => void signOut() },
  ];
  return (
    <Menu
      align="end"
      trigger={
        <button type="button" className="flex h-9 items-center gap-2 rounded-md px-1.5 text-dim transition-colors hover:bg-raised hover:text-text">
          <span aria-hidden className="flex size-6 items-center justify-center rounded-sm bg-accent-soft text-[11px] font-semibold text-accent">{initials(user.full_name)}</span>
          <span className="sr-only">Account of {user.full_name}</span>
          <span aria-hidden className="hidden max-w-44 truncate text-sm font-medium lg:block">{user.full_name}</span>
          <ChevronDown size={14} aria-hidden />
        </button>
      }
      items={items}
    />
  );
}
