import type { Metadata } from 'next';
import Link from 'next/link';
import { Article, type ArticleSection } from '@/components/shell/article';
import { OperatorNotice, OperatorText } from '@/components/shell/operator-text';

export const metadata: Metadata = { title: 'Privacy' };

const sections: ArticleSection[] = [
  {
    id: 'controller',
    title: 'Who is responsible',
    body: (
      <>
        <p>The institution that operates this installation decides who may use it and what it is used for. It is responsible for the personal data processed here.</p>
        <ul>
          <li>Operator: <OperatorText of="operator">name and address of the institution</OperatorText></li>
          <li>Data protection contact: <OperatorText of="dataProtection">name, email and phone number</OperatorText></li>
          <li>Purpose and legal basis: <OperatorText of="legalBasis">for example the ethics approval, the consent form or the legal provision that covers the project</OperatorText></li>
        </ul>
        <p>The developers of NeurOptra receive no data from this installation.</p>
      </>
    ),
  },
  {
    id: 'data',
    title: 'What is stored',
    body: (
      <>
        <h3>About people with an account</h3>
        <ul>
          <li>Name, email address, title, specialty, affiliation, role and institution.</li>
          <li>A one-way hash of the password. The password itself is never stored.</li>
          <li>The secret of the second factor, if one is set up, and hashes of the recovery codes.</li>
          <li>For every active session: start, last activity, network address and browser identification.</li>
          <li>Preferences such as the color theme.</li>
        </ul>
        <h3>About patients</h3>
        <ul>
          <li>The image files that users upload, and the image volumes prepared from them.</li>
          <li>Case details that users enter: identifier, name, region, pathology, procedure, notes and tags.</li>
          <li>Segmentations, models, plans, measurements and comments that belong to a case.</li>
        </ul>
        <h3>About use</h3>
        <p>
          An audit log records who opened, changed, shared, exported or deleted what, when, and from which network address. It contains identifiers, never patient names or image contents. Its entries are chained, so that a later change can be detected.
        </p>
      </>
    ),
  },
  {
    id: 'deidentification',
    title: 'De-identification and its limits',
    body: (
      <>
        <p>During import, NeurOptra removes identifying attributes from DICOM headers unless the user switches this off. An institution can make it mandatory. It cannot recognize everything:</p>
        <ul>
          <li>Text burned into the pixels of an image is not removed.</li>
          <li>A face can be reconstructed from an MRI or CT of the head. Such images stay identifiable in principle, whatever the header says.</li>
          <li>Case names, notes and comments are stored as entered. Do not put a patient’s name there. Names of uploaded files are replaced as soon as the files are imported or discarded; only where the removal of identifying attributes is switched off do they stay as they are.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'browser',
    title: 'What is stored in your browser',
    body: (
      <>
        <p>One cookie, <code>np_session</code>, keeps you signed in. It is strictly necessary, cannot be read by scripts and is removed when the session ends. The browser’s local storage holds your color theme, the arrangement of the workstation’s panels and, while an upload is unfinished, its random identifiers so that you can resume it. Images and case details are never written to disk by the browser application.</p>
        <p>There are no analytics, no advertising, no fonts or scripts from other servers, and no calls to external services.</p>
      </>
    ),
  },
  {
    id: 'access',
    title: 'Who can see it',
    body: (
      <>
        <ul>
          <li>The owner of a case, and people the owner shared it with, until the sharing ends or is revoked.</li>
          <li>Administrators manage accounts and policy. Their role does not open cases of others. They can assign the cases of a person who left to somebody else, which is recorded.</li>
          <li>Image files, masks and models are encrypted on the server with a separate key for each case. Whoever operates the server and holds its master key can technically decrypt them.</li>
        </ul>
        <p>Technical operation of the server: <OperatorText of="hosting">department or contractor, location of the servers</OperatorText></p>
      </>
    ),
  },
  {
    id: 'retention',
    title: 'How long it is kept',
    body: (
      <>
        <p>Cases are kept until their owner deletes them, or until the period that the institution set for archived cases has passed. Deleting a case first destroys its encryption key, then its files and database records. This cannot be undone.</p>
        <p>Audit entries remain after a case is deleted, because they document the deletion. Backups are made by the operator and follow their own schedule: <OperatorText of="backups">backup retention period</OperatorText></p>
      </>
    ),
  },
  {
    id: 'rights',
    title: 'Your rights',
    body: (
      <>
        <p>You can see and change your profile, end sessions and view your storage under <Link href="/settings">Settings</Link>. For access, correction, erasure or an objection beyond that, contact the operator named above. Patients should contact the institution that treated them.</p>
        <p>Supervisory authority: <OperatorText of="authority">name and contact of the competent authority</OperatorText></p>
      </>
    ),
  },
];

export default function PrivacyPage() {
  return (
    <Article
      title="Privacy"
      intro={<><p>How this installation of NeurOptra handles personal data: what is stored, where, for how long, and who can see it.</p><OperatorNotice of={['operator', 'dataProtection', 'legalBasis', 'hosting', 'backups', 'authority']} /></>}
      sections={sections}
    />
  );
}
