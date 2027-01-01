import Link from 'next/link';
import { HelpTable, type HelpTopic } from '../parts';

export const cases: HelpTopic = {
  slug: 'cases',
  title: 'Cases',
  summary: 'Create, find, copy, archive and delete cases.',
  intro: <p>The case list shows the cases you own and the cases that others share with you.</p>,
  sections: [
    {
      id: 'create',
      title: 'Create a case',
      body: (
        <>
          <p>Choose <strong>New case</strong>. A case needs an identifier and a name; region, pathology, procedure, tags and notes are optional but make it easier to find.</p>
          <p>
            Identifier, name and notes are stored as you type them. Identifier and name appear in lists, reports and exports, the notes on the page of the case. Use a study code or a description such as “Left temporal glioma, awake”, not the name or the hospital number of the patient. If your institution permits identifying data, turn on <strong>Contains identifying patient data</strong>. The case then carries a badge in the list, on its page and in the workstation, and everybody is reminded before they share it or export something from it.
          </p>
        </>
      ),
    },
    {
      id: 'find',
      title: 'Find a case',
      body: (
        <>
          <p>The search looks in the name, identifier, pathology, procedure, notes and tags. With several words, a case must contain all of them.</p>
          <p>Filters narrow the list by status, owner, region, pathology, procedure and modality. Search and filters are part of the address of the page, so you can bookmark a view you need often.</p>
          <p><strong>Continue where you left off</strong> leads straight back into the workstation of the case you opened last.</p>
        </>
      ),
    },
    {
      id: 'duplicate',
      title: 'Duplicate a case',
      body: (
        <>
          <p>A duplicate is an independent copy that belongs to you: images, segmentations and models, with or without the plans. Use it to let several people plan the same operation without seeing each other’s work.</p>
          <p>Comments, shares, the activity log and earlier versions of plans stay with the original.</p>
        </>
      ),
    },
    {
      id: 'archive-delete',
      title: 'Archive or delete a case',
      body: (
        <>
          <HelpTable
            head={['', 'Archive', 'Delete']}
            rows={[
              ['What happens', 'The case leaves the active list and can no longer be changed. You can still open and export it.', 'The case and everything in it is destroyed, for everyone it was shared with.'],
              ['Can it be undone?', 'Yes, move it back to active at any time.', 'No.'],
              ['Storage', 'Still counts.', 'Is freed.'],
              ['Who can do it', 'The owner', 'The owner, after typing the identifier of the case'],
            ]}
          />
          <p>A case cannot be archived while something is still being imported or calculated in it. Wait until it has finished, or cancel it, and then archive the case. An upload that is still on its way is put on hold when the case is archived. <strong>Discard</strong> deletes what has already arrived; otherwise the server deletes it after a day. Before that, the upload can go on once the case was moved back to active.</p>
          <p>Each case is encrypted with its own key. Deleting a case destroys that key first, which makes every stored file unreadable at once. Backups made by your institution follow their own schedule.</p>
          <p>An institution can have archived cases deleted automatically after a number of days. Your administrator can tell you whether that is the case. For cases that you archived before joining the institution, the days count from the day you joined.</p>
          <p>A single surface that you delete leaves the list at once, and plans that show it lose it the next time they are opened. It counts toward the storage until the server removes its files: after a day, or later if a plan or an earlier version of a plan still refers to it.</p>
        </>
      ),
    },
    {
      id: 'storage',
      title: 'Storage',
      body: <p>The cases you own count toward your storage, whoever added the files. <Link href="/settings?section=storage">Settings, Storage</Link> shows how much each of them takes. When the storage is full, uploads, copies of cases, and new or changed masks and models are refused until you delete something. Plans can still be saved, but not new shapes that a surgical step makes. Sizes count in steps of 1,024: one gigabyte (GB) is 1,024 megabytes.</p>,
    },
  ],
};
