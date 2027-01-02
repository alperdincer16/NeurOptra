import { HelpTable, type HelpTopic } from '../parts';

export const sharing: HelpTopic = {
  slug: 'sharing',
  title: 'Sharing and comments',
  summary: 'Give colleagues access, discuss a case, and see who did what.',
  intro: <p>Nobody sees your cases unless you share them. This includes the administrators of your institution. Only when your account was disabled can they transfer your cases to another member, also to themselves.</p>,
  sections: [
    {
      id: 'share',
      title: 'Share a case',
      body: (
        <>
          <p>Open the Sharing tab, enter the email address of your colleague, and choose what they may do. They need a NeurOptra account on this installation with a confirmed email address. The case is in their list at once. If the server can send email, a message tells them that you shared a case, without its name or any other detail; the note after sharing says whether one was sent.</p>
          <HelpTable
            head={['Action', 'View', 'Edit', 'Owner']}
            rows={[
              ['Open, measure, export, comment', 'Yes', 'Yes', 'Yes'],
              ['Change images, segmentations, models and plans', 'No', 'Yes', 'Yes'],
              ['Share, archive or delete the case, delete models that were built from a segmentation, see the activity', 'No', 'No', 'Yes'],
            ]}
          />
          <p>Access ends after 30 days unless you choose another time, or <strong>Never</strong>, under <strong>Access ends</strong>. You can change or remove access at any time, and it takes effect immediately. After 20 addresses within an hour that a case cannot be shared with, you have to wait before you try the next. Files that somebody already exported are out of your control. So is a copy of the case: everybody you share it with can make one with <strong>Duplicate</strong>, even if they can only view the case, and it belongs to them. Only accounts with the role Viewer cannot.</p>
          <p>Your institution may forbid sharing with people outside, or limit how long a share lasts. If it forbids it later, people outside lose their access at once, and the list under <strong>People with access</strong> says so. Accounts with the role Viewer can neither change a case nor comment on it, whatever permission you give them.</p>
        </>
      ),
    },
    {
      id: 'comments',
      title: 'Comments',
      body: (
        <>
          <p>Everyone with access can read the comments of a case. In the workstation you can attach a comment to a point in the anatomy and to a step of the plan; the Comments tab links back to that plan. Mark a comment as resolved when it is dealt with. It stays available under <strong>All</strong>.</p>
          <p>Comments are stored as written. Do not mention the patient by name.</p>
        </>
      ),
    },
    {
      id: 'activity',
      title: 'Activity',
      body: <p>The owner of a case sees on the Activity tab who opened, changed, shared or exported it, and when. Entries cannot be edited or deleted.</p>,
    },
  ],
};
