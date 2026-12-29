import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { textOf } from '../page.fixtures';
import ContactPage from '@/app/(public)/contact/page';
import PrivacyPage from '@/app/(public)/privacy/page';
import TermsPage from '@/app/(public)/terms/page';
import { STATEMENTS } from '@/lib/site-config';

vi.mock('server-only', () => ({}));
afterEach(() => void vi.unstubAllEnvs());

const privacy = () => textOf(createElement(PrivacyPage));
const terms = () => textOf(createElement(TermsPage));

describe('the address for support', () => {
  const contact = () => textOf(createElement(ContactPage));
  it('is a marked gap that names the setting, and is read from it', () => {
    expect(contact()).toContain('set as SUPPORT_EMAIL');
    vi.stubEnv('SUPPORT_EMAIL', 'support@hospital.example');
    expect(contact()).toContain('support@hospital.example');
    expect(contact()).not.toContain('set as');
  });

  it('stays a gap when it is not an address', () => {
    for (const value of [' ', 'support', 'mailto:<a@b.example>']) {
      vi.stubEnv('SUPPORT_EMAIL', value);
      expect(contact()).toContain('set as SUPPORT_EMAIL');
    }
  });
});

describe('what only the operator can say', () => {
  it('is a marked gap that names its setting until it is set', () => {
    const { liability, law, ...rest } = STATEMENTS;
    for (const name of Object.values(rest)) expect(privacy()).toContain(`set as ${name}`);
    for (const name of [liability, law]) expect(terms()).toContain(`set as ${name}`);
    for (const page of [privacy(), terms()]) expect(page).toContain('must be completed by that institution');
  });

  it('is shown as it was written, and the notice goes with the last gap', () => {
    vi.stubEnv('SITE_OPERATOR', ' University Hospital <Example>, 1 Main Street ');
    expect(privacy()).toContain('Operator: University Hospital <Example>, 1 Main Street');
    expect(privacy()).toContain('must be completed by that institution');
    for (const name of Object.values(STATEMENTS)) vi.stubEnv(name, `text of ${name}`);
    for (const page of [privacy(), terms()]) {
      expect(page).not.toContain('must be completed');
      expect(page).not.toContain('set as');
    }
    expect(terms()).toContain('text of SITE_APPLICABLE_LAW');
  });
});
