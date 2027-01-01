import Link from 'next/link';
import { HelpTable, type HelpTopic } from '../parts';

export const account: HelpTopic = {
  slug: 'account',
  title: 'Account and security',
  summary: 'Registration, sign-in, second factor, recovery codes and sessions.',
  intro: <p>Your account opens the door to patient data. These settings protect it.</p>,
  sections: [
    {
      id: 'create',
      title: 'Create an account',
      body: (
        <>
          <p>Open <Link href="/register">Create an account</Link> and say who will use it.</p>
          <HelpTable
            head={['Choice', 'What you get']}
            nameWidth="9rem"
            rows={[
              ['Only me', 'A personal account. You can share cases with other people who have an account on this installation.'],
              ['My institution', 'A new institution with you as its first administrator. You then invite colleagues and set the security policy.'],
              ['I was invited', 'A place in an institution that sent you an invitation. Open the link in that email, or paste it here.'],
            ]}
          />
          <p>NeurOptra then sends you an email. Open the link in it and choose <strong>Confirm email address</strong>; before that you cannot sign in. The link is valid for 48 hours. If nothing arrives, look in the spam folder or choose <strong>Send the link again</strong>.</p>
          <p>Some installations create accounts by invitation only. The page then says so; ask the administrator of your institution to invite you.</p>
          <p>An installation that was only set up to try NeurOptra out sends no mail. It shows its messages on the page itself, under <strong>Development mail</strong>.</p>
        </>
      ),
    },
    {
      id: 'password',
      title: 'Password',
      body: (
        <>
          <p>A password needs at least 12 characters, must not contain your email name, and must not be a common one. A sentence of several unrelated words works well.</p>
          <p>If you forgot it, choose <Link href="/forgot-password">Forgot password?</Link> on the sign-in page. The link you receive is valid for one hour. A new password ends all your sessions.</p>
          <p>After five wrong attempts the account is locked for a while. Waiting is enough to unlock it.</p>
          <p>As long as you have not confirmed your address, the page answers as it does for a wrong password, because it does not tell strangers who has an account. Choose <strong>Send a new link</strong> there if the message is gone.</p>
        </>
      ),
    },
    {
      id: 'second-factor',
      title: 'Second factor',
      body: (
        <>
          <p>With a second factor, signing in needs a six-digit code from an authenticator app on your phone, in addition to the password. Set it up under <Link href="/settings?section=security">Settings, Security</Link>; you need your password for this. Your institution may require it.</p>
          <p>You receive ten recovery codes. Each works once in place of the app. Print them or keep them in a password manager, not on the same phone. In the settings, <strong>New recovery codes</strong> replaces the codes that you have. To use another phone, choose <strong>Turn off</strong> there and set up the second factor again. If your institution requires one, you cannot turn it off; ask an administrator to remove it first. If you lose the phone and the codes, an administrator of your institution can remove the second factor. Without an institution, only the operator of your installation can help.</p>
        </>
      ),
    },
    {
      id: 'sessions',
      title: 'Automatic sign-out',
      body: (
        <>
          <p>NeurOptra signs you out after a period without activity, 30 minutes unless your institution chose another value. Two minutes before, it asks whether you are still there. Running jobs do not count as activity, but they are not lost: they run on the server. An upload counts as activity as long as it sends data; one that was interrupted continues after you sign in again.</p>
          <p>A session ends after 12 hours in any case. After signing in again you return to the page you were on. If something in the workstation is not stored yet when a session ends, the page is covered and waits: sign in again in a new tab, then come back to it.</p>
          <p>Settings, Security lists where you are signed in. End every session that you do not recognize, and change your password.</p>
        </>
      ),
    },
    {
      id: 'institution',
      title: 'Join an institution',
      body: <p>An institution can only be joined by invitation. If you already have an individual account with the invited address, accept the invitation with your current password and, if the account has a second factor, with a code. Your cases move with you, and the policy of the institution applies to them from then on. If it deletes archived cases after some time, the page says so; for cases that you have archived before, the days count from the day you join. To keep such a case, move it back to active before you join. Its administrators can disable your account and then give your cases to a colleague.</p>,
    },
  ],
};
