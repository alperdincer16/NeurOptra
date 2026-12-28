import type { Metadata } from 'next';
import Link from 'next/link';
import { Article, FillIn, type ArticleSection } from '@/components/shell/article';
import { InstallationStatus } from '@/components/shell/installation-status';
import { supportEmail } from '@/lib/site-config';

export const metadata: Metadata = { title: 'Contact and support' };

export default function ContactPage() {
  const email = supportEmail();
  const mail = (subject: string) => <a href={`mailto:${email}?subject=${encodeURIComponent(subject)}`}>{email}</a>;
  const missing = <FillIn>support address of this installation, set as NEXT_PUBLIC_SUPPORT_EMAIL</FillIn>;

  const sections: ArticleSection[] = [
    {
      id: 'support',
      title: 'Technical support',
      body: (
        <>
          <p>Write to {email ? mail('NeurOptra support') : missing} when something does not work or gives a result you do not understand.</p>
          <p>It helps to include:</p>
          <ul>
            <li>what you did, what you expected and what happened instead,</li>
            <li>the exact wording of the error message,</li>
            <li>the case identifier, never the patient’s name,</li>
            <li>your browser and the time at which it happened.</li>
          </ul>
          <InstallationStatus />
        </>
      ),
    },
    {
      id: 'patient-data',
      title: 'Never send patient data by email',
      body: <p>Do not attach images, screenshots or reports that could identify a patient. If somebody needs to look at a case, share it inside NeurOptra with an end date instead.</p>,
    },
    {
      id: 'accounts',
      title: 'Accounts, roles and invitations',
      body: (
        <>
          <p>Members of an institution turn to its administrator, who can send invitations, change roles, disable accounts and hand over cases. You can reset a forgotten password yourself: <Link href="/forgot-password">reset password</Link>.</p>
          <p>If you lost your second factor and your recovery codes, an administrator of your institution can remove the second factor, so that your password is enough to sign in again. If you belong to no institution, or are its only administrator, only the operator of the server can do this, after checking who you are.</p>
        </>
      ),
    },
    {
      id: 'security',
      title: 'Security problems and data protection',
      body: (
        <>
          <p>Report a suspected vulnerability, a lost device or a case that was shared with the wrong person immediately{email ? <> to {mail('NeurOptra security report')}</> : null}. Revoke the sharing or end the session under <Link href="/settings?section=security">Settings</Link> first, then write.</p>
          <p>Questions about personal data go to the data protection contact named in the <Link href="/privacy">privacy notice</Link>.</p>
        </>
      ),
    },
    {
      id: 'help',
      title: 'Before you write',
      body: <p>The <Link href="/help">user guide</Link> covers every step from upload to export, and the <Link href="/help/limitations">known limitations</Link> explain results that look wrong but are expected.</p>,
    },
  ];

  return (
    <Article
      title="Contact and support"
      intro="NeurOptra is operated by the institution that installed it. These are the ways to reach the people who run it."
      sections={sections}
    />
  );
}
