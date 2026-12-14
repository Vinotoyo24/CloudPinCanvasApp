// Shared "who's here right now" tracking for add.html and viewer.html.
//
// Identity: each browser already gets a stable Firebase anonymous-auth
// uid from firebase-config.js's `ready` (the same browser keeps the same
// uid across reloads; a different browser/device/incognito window always
// gets a different one). That uid is paired here with a friendly
// nickname generated once and kept in this browser's localStorage, so
// the same browser always shows up with the same name, and clearing
// site data or switching browsers shows up as a new person — same as
// the uid itself would.
//
// Realtime-ness: Firestore has no built-in "this client just
// disconnected" signal (that's a Realtime Database feature) — so this
// is a simple heartbeat instead. Every open tab touches its own
// `presence/{uid}` doc every HEARTBEAT_MS. Anyone whose doc hasn't been
// touched in the last STALE_MS is treated as gone when listing who's
// online; there's nothing to clean up, a stale doc just stops counting.
// The best-effort delete on page close just tidies things up a little
// sooner — browsers don't guarantee it runs or completes.

import { ready, db, auth } from './firebase-config.js';
import {
  doc, setDoc, deleteDoc, onSnapshot, collection, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const HEARTBEAT_MS = 15000;
const STALE_MS = 30000;

const ADJECTIVES = ['Quiet', 'Bright', 'Lucky', 'Swift', 'Calm', 'Bold', 'Gentle', 'Clever', 'Sunny', 'Wandering'];
const ANIMALS = ['Fox', 'Otter', 'Heron', 'Lynx', 'Sparrow', 'Koala', 'Falcon', 'Panda', 'Whale', 'Rabbit'];

function getNickname() {
  try {
    const saved = localStorage.getItem('mood-presence-nickname');
    if (saved) return saved;
  } catch { /* ignore */ }
  const name = `${ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)]} ${ANIMALS[Math.floor(Math.random() * ANIMALS.length)]}`;
  try { localStorage.setItem('mood-presence-nickname', name); } catch { /* ignore */ }
  return name;
}

// page: 'viewer' | 'add' — just lets a listener show what someone's doing.
// onChange (optional): called with an array of { uid, nickname, page, isYou }
// for everyone currently "online", every time the set changes. Pass it
// only from whichever page actually renders a presence UI; the other
// page can call startPresence(page) with no onChange and just be counted.
export function startPresence(page, onChange) {
  const nickname = getNickname();
  let myUid = null;
  let timer = null;
  let stopped = false;

  ready.then(() => {
    if (stopped) return;
    myUid = auth.currentUser.uid;
    const ref = doc(db, 'presence', myUid);
    const touch = () => setDoc(ref, { nickname, page, lastSeen: serverTimestamp() }).catch(() => { /* non-fatal */ });

    touch();
    timer = setInterval(touch, HEARTBEAT_MS);

    window.addEventListener('beforeunload', () => {
      deleteDoc(ref).catch(() => { /* best-effort only */ });
    });

    if (onChange) {
      onSnapshot(collection(db, 'presence'), (snap) => {
        const now = Date.now();
        const people = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data();
          const lastSeen = (data.lastSeen && typeof data.lastSeen.toMillis === 'function') ? data.lastSeen.toMillis() : 0;
          if (now - lastSeen > STALE_MS) return; // hasn't heartbeated recently — treat as gone
          people.push({
            uid: docSnap.id,
            nickname: data.nickname || 'Someone',
            page: data.page || 'viewer',
            isYou: docSnap.id === myUid
          });
        });
        onChange(people);
      }, () => { /* non-fatal — presence is a nice-to-have, not core sync */ });
    }
  });

  return {
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (myUid) deleteDoc(doc(db, 'presence', myUid)).catch(() => { /* ignore */ });
    }
  };
}
