import { HelpTable, type HelpTopic } from '../parts';

export const sharing: HelpTopic = {
  slug: 'sharing',
  title: 'Sharing and comments',
  summary: 'Give colleagues access, discuss a case, and see who did what.',
  intro: <p>Nobody sees your cases unless you share them. This includes the administrators of your institution.</p>,
  sections: [
    {
      id: 'share',
      title: 'Share a case',
      body: (
        <>
          <p>Open the Sharing tab, enter the email address of your colleague, and choose what they may do. They need a NeurOptra account on this installation with a confirmed email address.</p>
          <HelpTable
            head={['Action', 'View', 'Edit', 'Owner']}
            rows={[
              ['Open, measure, export', 'Yes', 'Yes', 'Yes'],
              ['Change images, segmentations, models and plans', 'No', 'Yes', 'Yes'],
              ['Share, archive, delete, see the activity', 'No', 'No', 'Yes'],
            ]}
          />
          <p>Set an end date when the access is only needed for a while. You can change or remove access at any time, and it takes effect immediately. Files that somebody already exported are out of your control.</p>
          <p>Your institution may forbid sharing with people outside, or limit how long a share lasts. Accounts with the role Viewer can never change a case, whatever permission you give them.</p>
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
