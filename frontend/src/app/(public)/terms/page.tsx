import type { Metadata } from 'next';
import Link from 'next/link';
import { Article, type ArticleSection } from '@/components/shell/article';
import { OperatorNotice, OperatorText } from '@/components/shell/operator-text';

export const metadata: Metadata = { title: 'Terms of use' };

const sections: ArticleSection[] = [
  {
    id: 'purpose',
    title: 'What NeurOptra is for',
    body: (
      <>
        <p>NeurOptra is software for research and education in neurosurgical imaging and planning. <strong>It is not a medical device.</strong> It has no regulatory clearance or approval in any country and it is not clinically validated.</p>
        <p>You must not use it to diagnose a patient, to decide on a treatment, to guide a procedure or to position an instrument. A plan made here is an exercise or a research result. Clinical decisions must be based on the original images and on systems that are approved for that purpose.</p>
      </>
    ),
  },
  {
    id: 'accounts',
    title: 'Accounts',
    body: (
      <ul>
        <li>An account belongs to one person. Do not share it, and do not let others work in your session.</li>
        <li>Keep your password and recovery codes secret, and use a second factor when you work with patient data.</li>
        <li>Sign out on shared computers. Sessions end by themselves after a period without activity.</li>
        <li>Tell the operator at once if you believe that somebody else used your account.</li>
      </ul>
    ),
  },
  {
    id: 'data',
    title: 'Images and data you upload',
    body: (
      <>
        <ul>
          <li>Upload only data that you are allowed to use for the purpose, for example under an ethics approval or the patient’s consent.</li>
          <li>Keep de-identification switched on unless the project requires identifiable data and the institution has agreed to it. Read what de-identification cannot do in the <Link href="/privacy#deidentification">privacy notice</Link>.</li>
          <li>You remain responsible for the cases you own, including whom you share them with and what you export.</li>
          <li>Exported files leave the protection of this installation. Store and send them according to the rules of your institution.</li>
        </ul>
        <p>Your data stays yours. Using NeurOptra gives neither the operator nor the developers rights to it beyond what is needed to run the service.</p>
      </>
    ),
  },
  {
    id: 'results',
    title: 'Results and their limits',
    body: (
      <>
        <p>Segmentations, models, registrations and measurements can be wrong. Automatic results are a proposal, atlas-based structures are estimates, and simulated anatomy shows what a step would change under simplified assumptions. Compare every result with the original images before you rely on it for research or teaching, and state its origin when you publish it.</p>
        <p>The <Link href="/help/limitations">known limitations</Link> are part of these terms.</p>
      </>
    ),
  },
  {
    id: 'conduct',
    title: 'What is not allowed',
    body: (
      <ul>
        <li>Trying to identify a person from de-identified images.</li>
        <li>Bypassing access restrictions, probing for cases of others, or disturbing the service.</li>
        <li>Uploading malicious files or content that is unrelated to the purpose.</li>
        <li>Removing or hiding the labels that tell original, estimated and simulated anatomy apart in reports or exported material.</li>
      </ul>
    ),
  },
  {
    id: 'availability',
    title: 'Availability and warranty',
    body: (
      <>
        <p>The software is provided as it is, without warranty of any kind, in particular without a warranty that it is accurate, uninterrupted or fit for a particular purpose. The operator may interrupt it for maintenance. Keep your own copies of images and results that you cannot afford to lose.</p>
        <p>Liability of the operator: <OperatorText of="liability">provisions that apply at the institution</OperatorText></p>
      </>
    ),
  },
  {
    id: 'end',
    title: 'Ending use',
    body: (
      <>
        <p>You can stop using NeurOptra at any time. Delete or hand over your cases first. The operator can disable an account when these terms are violated or when its holder leaves the institution, and can assign the cases to somebody else.</p>
        <p>Applicable law and place of jurisdiction: <OperatorText of="law">to be completed by the institution</OperatorText></p>
      </>
    ),
  },
  {
    id: 'credits',
    title: 'Third-party material',
    body: (
      <p>The cranial sample case, atlas-based estimates and the figures on this website use the ICBM 152 nonlinear average brain, © 1993–2004 Louis Collins, McConnell Brain Imaging Centre, Montreal Neurological Institute, McGill University. It is used under its license, which permits use for any purpose if this notice is kept and gives no warranty.</p>
    ),
  },
];

export default function TermsPage() {
  return (
    <Article
      title="Terms of use"
      intro={<><p>The conditions for using this installation of NeurOptra. By creating an account you accept them.</p><OperatorNotice of={['liability', 'law']} /></>}
      sections={sections}
    />
  );
}
