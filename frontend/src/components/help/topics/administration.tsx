import { ScrollBox } from '@/components/shell/scroll-box';
import { roleOptions } from '@/lib/labels';
import { Caution, HelpTable, type HelpTopic } from '../parts';

export const administration: HelpTopic = {
  slug: 'administration',
  title: 'Administration',
  summary: 'Members, roles, policy, the audit log and the state of the server.',
  intro: <p>Administrators manage who can use NeurOptra in their institution and under which rules. The role gives no access to cases: an administrator sees a case only if its owner shares it, or if it was transferred to them after the account of its owner was disabled.</p>,
  sections: [
    {
      id: 'members',
      title: 'Members and roles',
      body: (
        <>
          <p>Whoever registered the institution is its first administrator. Everybody else joins by invitation. Send one under <strong>Invitations</strong>: the link works once, for the invited address only, until the date shown in the list. Tell people that it comes, because the email does not name your institution. You can invite an address three times per hour at most, and an institution sends at most 50 invitations per hour.</p>
          <HelpTable head={['Role', 'What it is for']} rows={roleOptions.map((role) => [role.label, role.description])} />
          <p>Surgeon, Resident and Researcher have the same rights; the names only say what somebody does. An institution always keeps at least one active administrator.</p>
        </>
      ),
    },
    {
      id: 'leaving',
      title: 'When somebody leaves',
      body: (
        <ol>
          <li>Disable the account. The person is signed out everywhere and loses all access at once. The account and its cases are kept.</li>
          <li>Transfer the cases to a colleague who continues the work. This works only after the account was disabled, and the audit log records every case that moves. Existing shares stay as they are. The person gets an email that says how many cases were transferred.</li>
        </ol>
      ),
    },
    {
      id: 'locked-out',
      title: 'When somebody is locked out',
      body: (
        <>
          <p>A forgotten password can be replaced from the sign-in page. For a member who lost both the phone and the recovery codes, choose <strong>Remove second factor</strong> in the menu of the member on the tab <strong>Members</strong>. The person is signed out everywhere, and the old recovery codes stop working. From then on the password alone is enough until a new second factor is set up. Make sure first that the request really comes from the owner of the account.</p>
          <p>You cannot do this for yourself; another administrator can. For accounts without an institution, and when there is no other administrator, the person who operates the server uses this command:</p>
          <ScrollBox label="Command" className="mt-3 bg-sunken px-3 py-2"><code className="num whitespace-nowrap text-[13px] text-text">neuroptra reset-mfa person@example.org</code></ScrollBox>
        </>
      ),
    },
    {
      id: 'policy',
      title: 'Policy',
      body: (
        <>
          <ul>
            <li><strong>Require a second factor</strong>: members without one must set it up before they can go on. Set up your own first.</li>
            <li><strong>Sign out after inactivity</strong>: between 5 and 240 minutes.</li>
            <li><strong>Allow sharing outside the institution</strong>: turning it off blocks existing external access at once. Shares that have not expired come back when it is turned on again, so end them on the case if they should stay closed.</li>
            <li><strong>Limit how long shares last</strong>: applies to new and changed shares.</li>
            <li><strong>Always remove identifying header fields</strong>: members can no longer turn the de-identification off. Files that are already stored stay as they are.</li>
            <li><strong>Delete archived cases automatically</strong>: they are destroyed after the number of days you set. For cases that somebody archived before joining, the days count from the day they joined.</li>
          </ul>
          <Caution><p>The last rule destroys cases for good. Tell your members before you turn it on, and check that it agrees with the record-keeping rules that apply to you.</p></Caution>
        </>
      ),
    },
    {
      id: 'audit',
      title: 'Audit log',
      body: (
        <>
          <p>The log records sign-ins, access to cases, changes, shares, exports and deletions, with person, time and network address. It contains no patient names and no image content. Filter it by action, person and date, or download it as CSV for your records.</p>
          <p>Each entry is signed together with the one before it. <strong>Check integrity</strong> recomputes the chain and reports the first entry that was changed, inserted or removed. Somebody with full control over the server could still replace the whole log. That can only be seen by comparing it with an earlier download, so store one regularly in a separate place.</p>
        </>
      ),
    },
    {
      id: 'system',
      title: 'System and AI models',
      body: (
        <>
          <p>The page <strong>System</strong> shows the version of the server, which functions work, and which AI models are installed.</p>
          <p>NeurOptra comes without trained models. Whoever operates the server can add one, and NeurOptra then offers it for the images it was made for. License, intended use and the images it needs are listed on that page. Many published models may not be used clinically or commercially.</p>
          <Caution><p>NeurOptra does not know how well a model works. Test it on images of your own before anybody relies on it.</p></Caution>
        </>
      ),
    },
  ],
};
