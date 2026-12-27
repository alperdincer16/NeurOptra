'use client';
import { Moon, Sun } from 'lucide-react';
import { IconButton } from '@/components/ui';
import { chooseTheme } from '@/lib/preferences';
import { useTheme } from '@/lib/theme';

export function ThemeSwitch() {
  const theme = useTheme();
  const other = theme === 'dark' ? 'light' : 'dark';
  return (
    <IconButton label={`Switch to the ${other} theme`} onClick={() => chooseTheme(other)}>
      {theme === 'dark' ? <Sun size={16} aria-hidden /> : <Moon size={16} aria-hidden />}
    </IconButton>
  );
}
