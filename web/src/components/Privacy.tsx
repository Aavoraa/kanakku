/**
 * What leaves this computer, said plainly wherever it happens (AI key, uploads, voice). Keep these in step with
 * the server: documents.ts (bills, workings, unmatched bank lines) and voice/engine.ts (requests + names).
 */
import { useApp } from '../state';

/** Privacy policies of the better-known services; others are named without a link. */
const PRIVACY: [RegExp, string][] = [
  [/anthropic/i, 'https://www.anthropic.com/legal/privacy'],
  [/openai/i, 'https://openai.com/policies/privacy-policy/'],
  [/gemini|google/i, 'https://ai.google.dev/gemini-api/terms'],
  [/openrouter/i, 'https://openrouter.ai/privacy'],
  [/groq/i, 'https://groq.com/privacy-policy/'],
  [/deepseek/i, 'https://platform.deepseek.com/downloads/DeepSeek%20Privacy%20Policy.html'],
  [/mistral/i, 'https://mistral.ai/terms/'],
  [/xai|grok/i, 'https://x.ai/legal/privacy-policy'],
];

/** The AI service AI calls go to, as the server names it (Anthropic unless another was chosen). */
function useAiService() {
  const name = useApp().status.aiProvider ?? 'Anthropic (Claude)';
  return { name, privacy: PRIVACY.find(([re]) => re.test(name))?.[1] ?? null, local: /Other/.test(name) };
}

export function AiDataNotice({ compact = false }: { compact?: boolean }) {
  const svc = useAiService();
  const policy = svc.privacy ? <a href={svc.privacy} target="_blank" rel="noreferrer">{svc.name.replace(/ \(.*\)$/, '')} privacy policy</a> : null;
  if (compact) {
    return (
      <p className="muted small">
        With AI on, PDFs and photos, sheets the app cannot read by itself, and bank lines no rule matches are sent to
        {' '}{svc.name} to be read. {policy}
      </p>
    );
  }
  return (
    <div className="muted small">
      <p><strong>What is sent to the AI service when AI is on.</strong> To the service whose key you enter here (now: {svc.name}).
        {svc.local ? ' A server on this computer or your network keeps the data local; an online one receives it over the internet:' : ' Over the internet:'}</p>
      <ul>
        <li>PDFs and photos you upload (bills, invoices, statements), and Excel or CSV sheets the app cannot read by itself;</li>
        <li>bank statement lines that no rule or earlier choice matches (date, amount and narration);</li>
        <li>what you say or type to the voice assistant;</li>
        <li>with each of these, your company&rsquo;s name and GSTIN and the names of your ledgers, parties and items, so they can be matched.</li>
      </ul>
      <p>Excel and CSV statements, journals and registers the app recognises are read on this computer.
        Whether a service may keep or train on what it receives depends on its own terms; check them{policy ? <> (see the {policy})</> : ''} before
        choosing one. These documents hold your customers&rsquo; and suppliers&rsquo; details, so make sure your own privacy notice to them allows this.</p>
    </div>
  );
}

/** Before the microphone is used: the browser, not Kannaku AI, turns speech into text, on its maker's servers. */
export function SpeechNotice({ wake }: { wake: boolean }) {
  const svc = useAiService();
  return (
    <>
      <p><strong>Before you use the microphone</strong></p>
      <p className="small">Voice uses your browser&rsquo;s speech recognition: <strong>Chrome sends the microphone audio to Google, and Edge to Microsoft</strong>,
        to turn it into text, under their own privacy policies. Kannaku AI receives only the text, never the audio.
        That text is sent to {svc.name} to understand it, and is kept in this company&rsquo;s voice log.</p>
      {wake && (
        <p className="small"><strong>&ldquo;Kannaku&rdquo; hands-free listening</strong> keeps the microphone on while this tab is showing,
          so everything said near the computer goes to Google or Microsoft to catch the word. It pauses while the tab is hidden (another tab
          is open, or the window is minimised). To post hands-free you say &ldquo;Kannaku, confirm&rdquo;; a bare &ldquo;yes&rdquo; nearby
          will not post anything. Turn it off at any time with the same tick box.</p>
      )}
    </>
  );
}
