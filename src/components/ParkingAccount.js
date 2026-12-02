import React, { useState } from 'react';
import { saveParkingVenue, sendParkingSignIn, signOutParking, useParkingSession } from '../parkingApi';

export function ParkingSignIn({ redirectPath, buttonText = 'Email me a sign-in link' }) {
  const [email, setEmail] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState('');
  const [error, setError] = useState('');

  async function sendLink(event) {
    event.preventDefault();
    setSending(true);
    setError('');
    setSent('');
    try {
      await sendParkingSignIn(email.trim(), redirectPath);
      setSent(email.trim());
    } catch (reason) {
      setError(reason.message === 'Venue sign-in has not been configured.' ? reason.message : 'Could not send a sign-in link. Check the address or try again in a minute.');
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="pk-stack" onSubmit={sendLink}>
      <label>Email address
        <input type="email" autoComplete="email" required maxLength={254} value={email}
          onChange={(event) => setEmail(event.target.value)} />
      </label>
      <button className="pk-primary" disabled={sending}>{sending ? 'Sending…' : buttonText}</button>
      {sent && <p role="status">Open the sign-in link sent to {sent} to continue on this browser.</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export default function PublishParkingVenue({ draft, saveDraft, onBack, onPublished }) {
  const { session, loading, error: sessionError } = useParkingSession();
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState('');

  async function publish() {
    setPublishing(true);
    setError('');
    try {
      const id = draft.draftId || window.crypto.randomUUID();
      saveDraft(id);
      const venue = await saveParkingVenue(id, null, draft);
      onPublished(venue);
    } catch (reason) {
      setError(reason.message);
      setPublishing(false);
    }
  }

  return (
    <main className="pk-page pk-narrow">
      <button className="pk-link" type="button" disabled={publishing} onClick={onBack}>Back to preview</button>
      <h1>Publish {draft.name.trim()}</h1>
      {loading ? <p role="status">Checking your account…</p> : session ? (
        <>
          <p>Publish this venue using {session.user.email}.</p>
          <button className="pk-primary" type="button" disabled={publishing} onClick={publish}>
            {publishing ? 'Publishing…' : 'Publish venue'}
          </button>
          <button className="pk-link" type="button" disabled={publishing} onClick={() => signOutParking().catch((reason) => setError(reason.message))}>Use a different email</button>
        </>
      ) : (
        <>
          <p>Enter your email to create an owner account or sign in. Your venue draft is saved in this browser.</p>
          <ParkingSignIn redirectPath="/admin/setup" />
        </>
      )}
      {(error || sessionError) && <p role="alert">{error || sessionError}</p>}
    </main>
  );
}
