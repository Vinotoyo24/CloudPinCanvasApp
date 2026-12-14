// Shared API-credit usage counter for add.html and viewer.html.
//
// This counts calls this app has made through the Cloudflare Worker, not
// the true remaining balance on either provider's account (Lobstr or
// Social Fetch) — neither provider's balance reflects usage from outside
// this app, and a live balance check would need extra Worker routes and
// secrets exposure to reason about. A simple shared counter in Firestore,
// bumped by whichever browser just made a successful call, is enough to
// answer "how many credits has this board burned so far" at a glance.
//
// Counts, not money: 1 Lobstr credit per successful single-pin lookup,
// 1 Social Fetch credit per page of board-pins results (not per pin —
// see pinterest-proxy-worker/README.md).

import { db } from './firebase-config.js';
import {
  doc, setDoc, onSnapshot, increment, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

// provider: 'lobstr' | 'socialfetch'
export function trackCredit(provider, amount = 1) {
  const field = `${provider}Credits`;
  setDoc(
    doc(db, 'usage', 'counters'),
    { [field]: increment(amount), lastUpdated: serverTimestamp() },
    { merge: true }
  ).catch(() => { /* best-effort only — never block the real action on this */ });
}

// onChange is called with { lobstrCredits, socialfetchCredits } (missing
// fields treated as 0) every time either count changes. Returns an
// unsubscribe function.
export function watchUsage(onChange) {
  return onSnapshot(
    doc(db, 'usage', 'counters'),
    (snap) => {
      const data = snap.data() || {};
      onChange({
        lobstrCredits: data.lobstrCredits || 0,
        socialfetchCredits: data.socialfetchCredits || 0
      });
    },
    () => { /* non-fatal — usage display is a nice-to-have */ }
  );
}
