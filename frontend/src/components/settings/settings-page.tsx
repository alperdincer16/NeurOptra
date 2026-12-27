'use client';
import { SectionPage } from '@/components/shell/section-page';
import { useAuth } from '@/lib/auth';
import { PreferenceSettings } from './preferences';
import { ProfileSettings } from './profile';
import { SecuritySettings } from './security';
import { StorageSettings } from './storage';

export function SettingsPage() {
  const user = useAuth((s) => s.auth?.user);
  if (!user) return null;
  return (
    <SectionPage
      title="Settings"
      sections={[
        { id: 'profile', label: 'Profile', content: <ProfileSettings user={user} /> },
        { id: 'security', label: 'Security', content: <SecuritySettings user={user} /> },
        { id: 'preferences', label: 'Preferences', content: <PreferenceSettings /> },
        { id: 'storage', label: 'Storage', content: <StorageSettings /> },
      ]}
    />
  );
}
